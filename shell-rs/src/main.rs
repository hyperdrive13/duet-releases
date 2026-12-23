//! Duet Matrix Grid desktop shell (replaces Electron).
//! Starts the local server (server/index.js on Node) on 127.0.0.1:4173 (or a free port), waits for it, and shows the
//! UI in the system WebView2 in a frameless window. Window buttons and dragging come through a tiny IPC; outside links
//! open in the default browser; closing asks the server to stop its children first. Data: "<drive>:\Duet Matrix Grid
//! Data" next to the install (DUET_GRID_DATA overrides), the same folder the Electron build used.
//! Linux: the same window on WebKitGTK (`scripts/linux.sh app`); data as in server/platform.js (DUET_DATA, else XDG).
#![cfg_attr(windows, windows_subsystem = "windows")]

use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::window::WindowBuilder;
use wry::WebViewBuilder;

#[cfg(windows)]
mod win {
    #[link(name = "kernel32")]
    extern "system" {
        pub fn CreateMutexW(a: *const u8, own: i32, name: *const u16) -> isize;
        pub fn GetLastError() -> u32;
        pub fn SetLastError(e: u32);
    }
    #[link(name = "user32")]
    extern "system" {
        pub fn FindWindowW(class: *const u16, title: *const u16) -> isize;
        pub fn SetForegroundWindow(h: isize) -> i32;
        pub fn ShowWindow(h: isize, cmd: i32) -> i32;
    }
    #[link(name = "shell32")]
    extern "system" {
        pub fn ShellExecuteW(h: isize, op: *const u16, file: *const u16, params: *const u16, dir: *const u16, show: i32) -> isize;
    }
    #[link(name = "bcrypt")]
    extern "system" {
        pub fn BCryptGenRandom(alg: isize, buf: *mut u8, len: u32, flags: u32) -> i32;
    }
    pub fn w(s: &str) -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() }
}

const TITLE: &str = "Duet Matrix Grid";
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug)]
enum Ev { Ipc(String), Restarted, ServerDied(i32), #[cfg(not(windows))] Show }

fn app_dir() -> PathBuf {
    if let Ok(d) = std::env::var("DUET_APP_DIR") { return PathBuf::from(d); }
    let exe = std::env::current_exe().unwrap_or_default();
    let base = exe.parent().map(Path::to_path_buf).unwrap_or_default();
    for c in [base.join("app"), base.join("resources").join("app"), base.join("..").to_path_buf()] {
        if c.join("server").join("index.js").exists() { return c; }
    }
    base
}
fn node_exe(base: &Path) -> PathBuf {
    if let Ok(n) = std::env::var("DUET_NODE") { return PathBuf::from(n); }
    let n = if cfg!(windows) { "node.exe" } else { "node" };
    for c in [base.join("node").join(n), base.join("..").join("node").join(n)] { if c.exists() { return c; } }
    PathBuf::from("node")
}
/// The folder the server keeps its files in, and the folder of the window's own log.
#[cfg(not(windows))]
fn data_dir(_: &Path) -> PathBuf {
    if let Some(d) = std::env::var_os("DUET_DATA").filter(|d| !d.is_empty()) { return PathBuf::from(d); }
    let xdg = std::env::var_os("XDG_DATA_HOME").map(PathBuf::from).filter(|d| d.is_absolute());
    xdg.unwrap_or_else(|| PathBuf::from(std::env::var_os("HOME").unwrap_or_else(|| "/tmp".into())).join(".local").join("share")).join("duet-matrix").join("data")
}
#[cfg(windows)]
fn data_dir(exe_dir: &Path) -> PathBuf { data_root(exe_dir).join("data") }
#[cfg(windows)]
fn data_root(exe_dir: &Path) -> PathBuf {
    if let Ok(d) = std::env::var("DUET_GRID_DATA") { return PathBuf::from(d); }
    let root = exe_dir.ancestors().last().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("C:\\"));
    root.join("Duet Matrix Grid Data")
}
fn port_free(p: u16) -> bool { TcpListener::bind(("127.0.0.1", p)).is_ok() }
fn free_port() -> u16 { TcpListener::bind(("127.0.0.1", 0)).and_then(|l| l.local_addr()).map(|a| a.port()).unwrap_or(4174) }

fn http(port: u16, method: &str, path: &str, timeout: Duration) -> Option<u16> {
    use std::io::{Read, Write};
    let mut s = TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), timeout).ok()?;
    s.set_read_timeout(Some(timeout)).ok()?;
    write!(s, "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").ok()?;
    let mut buf = [0u8; 64];
    let n = s.read(&mut buf).ok()?;
    std::str::from_utf8(&buf[..n]).ok()?.split(' ').nth(1)?.parse().ok()
}

/// The owner's proof (server/owner.js): random, made anew at every start of the window, kept in memory only. The server
/// gets it through stdin each time it is started, the window's own page through its start script, nobody else.
fn owner_token() -> std::io::Result<String> {
    let mut b = [0u8; 32];
    #[cfg(windows)] if unsafe { win::BCryptGenRandom(0, b.as_mut_ptr(), b.len() as u32, 2) } != 0 { return Err(std::io::Error::other("no random numbers")); }
    #[cfg(not(windows))] { use std::io::Read; std::fs::File::open("/dev/urandom")?.read_exact(&mut b)?; }
    Ok(b.iter().map(|x| format!("{x:02x}")).collect())
}

fn start_server(app: &Path, node: &Path, port: u16, data: &Path, token: &str) -> std::io::Result<Child> {
    use std::io::Write;
    let mut c = Command::new(node);
    c.arg(app.join("server").join("index.js")).arg("--owner-stdin").current_dir(app)
        .env("PORT", port.to_string()).env("DUET_DATA", data).env_remove("ELECTRON_RUN_AS_NODE")
        .stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)] { use std::os::windows::process::CommandExt; c.creation_flags(CREATE_NO_WINDOW); }
    let mut child = c.spawn()?;
    if let Some(mut i) = child.stdin.take() { let _ = i.write_all(token.as_bytes()); }      // closed here: the server reads to the end
    Ok(child)
}

/// A change to Duet that was going in when the PC went off (server/lab.js): its watcher is gone with it, so it is started
/// again. From a copy of its own file, which it deletes.
fn resume_watcher(app: &Path, node: &Path, data: &Path) {
    let watch = data.join("lab-watch.json");
    if !watch.exists() { return; }
    let copy = std::env::temp_dir().join(format!("duet-lab-watch-{}.mjs", std::process::id()));
    if std::fs::copy(app.join("server").join("lab-watch.mjs"), &copy).is_err() { return; }
    let mut c = Command::new(node);
    c.arg(&copy).arg(&watch).current_dir(std::env::temp_dir()).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)] { use std::os::windows::process::CommandExt; c.creation_flags(CREATE_NO_WINDOW); }
    let _ = c.spawn();
}

fn open_outside(url: &str) {
    if !(url.starts_with("http://") || url.starts_with("https://") || url.starts_with("mailto:")) { return; }
    #[cfg(windows)] unsafe { win::ShellExecuteW(0, win::w("open").as_ptr(), win::w(url).as_ptr(), std::ptr::null(), std::ptr::null(), 1); }
    #[cfg(not(windows))] if let Ok(mut c) = Command::new("xdg-open").arg(url).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn() { std::thread::spawn(move || { let _ = c.wait(); }); }
}

/// Linux: one window per user. The first start listens on a socket in the user's own runtime folder; a second start
/// connects to it, which brings the first window to the front, and ends.
#[cfg(not(windows))]
fn only_window() -> Option<Option<std::os::unix::net::UnixListener>> {
    use std::os::unix::net::{UnixListener, UnixStream};
    let Some(dir) = std::env::var_os("XDG_RUNTIME_DIR").filter(|_| std::env::var("DUET_SHELL_NOLOCK").is_err()) else { return Some(None) };
    let p = PathBuf::from(dir).join("duet-shell.sock");
    if UnixStream::connect(&p).is_ok() { return None; }
    let _ = std::fs::remove_file(&p);                     // left over from a window that did not end by itself
    Some(UnixListener::bind(&p).ok())
}

const INIT_JS: &str = r#"
(() => {
  const send = (m) => window.ipc.postMessage(m);
  window.duetWindow = { minimize: () => send('minimize'), toggleMaximize: () => send('maximize'), close: () => send('close') };
  document.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || e.detail > 1) return;
    const bar = e.target.closest && e.target.closest('.topbar');
    if (!bar || e.target.closest('button, a, input, select, textarea, .winbtns, [data-no-drag]')) return;
    send('drag');
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'F5' || (e.ctrlKey && e.key.toLowerCase() === 'r')) { e.preventDefault(); location.reload(); }
    if (e.ctrlKey && e.shiftKey && e.key.toLowerCase() === 'i') { e.preventDefault(); send('devtools'); }
    if (e.ctrlKey && !e.shiftKey && e.key.toLowerCase() === 'n') { e.preventDefault(); window.__duetNewChat ? window.__duetNewChat() : (location.hash = 'chat'); }
  }, true);
  document.documentElement.classList.add('is-desktop', 'is-rust-shell');
})();
"#;

fn boot(m: &str) { use std::io::Write; if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(std::env::temp_dir().join("duet-shell-boot.log")) { let _ = writeln!(f, "{m}"); } }

fn main() {
    boot("main");
    // one window: a second start brings the first to the front
    #[cfg(windows)] if std::env::var("DUET_SHELL_NOLOCK").is_err() { unsafe {
        win::SetLastError(0);
        win::CreateMutexW(std::ptr::null(), 0, win::w("Local\\DuetMatrixGridShell").as_ptr());
        if win::GetLastError() == 183 {
            let h = win::FindWindowW(std::ptr::null(), win::w(TITLE).as_ptr());
            if h != 0 { win::ShowWindow(h, 9); win::SetForegroundWindow(h); }
            return;
        }
    } }
    #[cfg(not(windows))] let Some(first_window) = only_window() else { return };
    boot("past mutex");
    let exe_dir = std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf)).unwrap_or_default();
    let app = app_dir();
    let node = node_exe(&exe_dir);
    let data = data_dir(&exe_dir);
    let _ = std::fs::create_dir_all(&data);
    let port: u16 = std::env::var("PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(if port_free(4173) { 4173 } else { free_port() });

    let log = |m: &str| { use std::io::Write; if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(data.parent().unwrap_or(&data).join("shell.log")) { let _ = writeln!(f, "{m}"); } };
    log(&format!("start: app={} node={} port={port}", app.display(), node.display()));
    let token = match owner_token() { Ok(t) => t, Err(e) => { log(&format!("no owner token: {e}")); return; } };
    resume_watcher(&app, &node, &data);
    let first = start_server(&app, &node, port, &data, &token);
    if let Err(e) = &first { log(&format!("server did not start: {e}")); }
    let server: Arc<Mutex<Option<Child>>> = Arc::new(Mutex::new(first.ok()));
    let event_loop = EventLoopBuilder::<Ev>::with_user_event().build();
    let proxy = event_loop.create_proxy();

    #[cfg(not(windows))] if let Some(l) = first_window {
        let proxy = proxy.clone();
        std::thread::spawn(move || for c in l.incoming() { if c.is_ok() { let _ = proxy.send_event(Ev::Show); } });
    }

    // watch the server: exit 75 = it asked to be restarted (self-evolution changed its own code)
    {
        let (server, app, node, data, proxy, token) = (server.clone(), app.clone(), node.clone(), data.clone(), proxy.clone(), token.clone());
        let mut tried = false;
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_millis(400));
            let mut g = server.lock().unwrap();
            let Some(ch) = g.as_mut() else { continue };
            if let Ok(Some(st)) = ch.try_wait() {
                let code = st.code().unwrap_or(-1);
                if code == 75 {
                    tried = false;
                    std::thread::sleep(Duration::from_millis(400));
                    *g = start_server(&app, &node, port, &data, &token).ok();
                    drop(g);
                    std::thread::sleep(Duration::from_millis(2500));
                    let _ = proxy.send_event(Ev::Restarted);
                } else {
                    *g = None;
                    drop(g);
                    // it died with a change to itself: the watcher takes that out, then it is started here, with its token
                    let lab = data.clone();
                    let (watch, result) = (lab.join("lab-watch.json"), lab.join("lab-result.json"));
                    if !tried && watch.exists() && !result.exists() {
                        tried = true;
                        let t = Instant::now();
                        while watch.exists() && !result.exists() && t.elapsed() < Duration::from_secs(120) { std::thread::sleep(Duration::from_millis(300)); }
                        *server.lock().unwrap() = start_server(&app, &node, port, &data, &token).ok();
                        std::thread::sleep(Duration::from_millis(2500));
                        let _ = proxy.send_event(Ev::Restarted);
                    } else { let _ = proxy.send_event(Ev::ServerDied(code)); }
                }
            }
        });
    }

    let t0 = Instant::now();
    while http(port, "GET", "/api/state", Duration::from_millis(1200)).map_or(true, |c| c >= 500) {
        if t0.elapsed() > Duration::from_secs(30) { break; }
        std::thread::sleep(Duration::from_millis(150));
    }

    let window = WindowBuilder::new().with_title(TITLE).with_decorations(false)
        .with_inner_size(tao::dpi::LogicalSize::new(1440.0, 920.0)).with_min_inner_size(tao::dpi::LogicalSize::new(1020.0, 700.0))
        .build(&event_loop).expect("window");
    let origin = format!("http://127.0.0.1:{port}");
    let (o2, o3) = (origin.clone(), origin.clone());
    let p2 = proxy.clone();
    let builder = WebViewBuilder::new()
        .with_url(format!("{origin}/"))
        .with_background_color((19, 18, 25, 255))
        .with_initialization_script(INIT_JS)
        // main frame of the app only: never a frame inside it, an artifact or another page
        .with_initialization_script_for_main_only(format!("if (window.top === window && location.origin === '{origin}' && !location.pathname.startsWith('/api/')) Object.defineProperty(window, 'duetOwner', {{ value: '{token}' }});"), true)
        .with_devtools(true)
        .with_ipc_handler(move |req| { let _ = p2.send_event(Ev::Ipc(req.body().clone())); })
        .with_navigation_handler(move |url| { if url.starts_with(&format!("{o2}/")) || url == o2 || url.starts_with("about:") || url.starts_with("data:") { true } else { open_outside(&url); false } })
        .with_new_window_req_handler(move |url, _| { if !url.starts_with(&o3) { open_outside(&url); } wry::NewWindowResponse::Deny });
    #[cfg(windows)] let webview = builder.build(&window).expect("webview");
    #[cfg(not(windows))] let webview = {
        use tao::platform::unix::WindowExtUnix;
        use wry::WebViewBuilderExtUnix;
        builder.build_gtk(window.default_vbox().expect("window box")).expect("webview")
    };

    let mut closing = false;
    event_loop.run(move |event, _, flow| {
        *flow = ControlFlow::Wait;
        match event {
            Event::UserEvent(Ev::Ipc(m)) => match m.as_str() {
                "minimize" => window.set_minimized(true),
                "maximize" => window.set_maximized(!window.is_maximized()),
                "close" => { closing = true; }
                "drag" => { let _ = window.drag_window(); }
                "devtools" => webview.open_devtools(),
                _ => {}
            },
            #[cfg(not(windows))] Event::UserEvent(Ev::Show) => { window.set_minimized(false); window.set_focus(); }
            Event::UserEvent(Ev::Restarted) => { let _ = webview.reload(); }
            Event::UserEvent(Ev::ServerDied(code)) => {
                let _ = webview.evaluate_script(&format!("document.body.insertAdjacentHTML('beforeend','<div style=\"position:fixed;inset:auto 20px 20px 20px;padding:14px;background:#2a1620;border:1px solid #ff4d5e;border-radius:10px;font:12px monospace;color:#ffd7dc;z-index:99\">local server stopped ({code}). Restart Duet Matrix.</div>')"));
            }
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => { closing = true; }
            _ => {}
        }
        if closing {
            window.set_visible(false);
            // the server stops its Python and engine children itself; then make sure it is gone
            let _ = http(port, "POST", "/api/shutdown", Duration::from_millis(900));
            let t = Instant::now();
            loop {
                let mut g = server.lock().unwrap();
                match g.as_mut().map(|c| c.try_wait()) {
                    Some(Ok(None)) if t.elapsed() < Duration::from_millis(2500) => { drop(g); std::thread::sleep(Duration::from_millis(50)); }
                    Some(Ok(None)) => { let _ = g.as_mut().unwrap().kill(); break; }
                    _ => break,
                }
            }
            *flow = ControlFlow::Exit;
        }
    });
}
