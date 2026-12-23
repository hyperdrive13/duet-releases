//! Duet Matrix Grid, native desktop window (egui on OpenGL, no browser engine).
//! Starts the local server (server/index.js on the bundled Node) when it is not already running, then talks to it
//! over its HTTP API. It redraws only on input, or while a reply streams in, so an idle window costs ~0 CPU.
//! Chat (the head agent), Models, Memory and Settings are native; the other screens open in the web view.
#![windows_subsystem = "windows"]

use eframe::egui::{self, Color32, RichText, Stroke, Vec2};
use serde_json::{json, Value};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

// ---------------------------------------------------------------- look (the grid palette)
const BG: Color32 = Color32::from_rgb(19, 18, 25);
const PANEL: Color32 = Color32::from_rgb(27, 26, 36);
const PANEL2: Color32 = Color32::from_rgb(34, 32, 46);
const LINE: Color32 = Color32::from_rgb(52, 49, 70);
const TEXT: Color32 = Color32::from_rgb(226, 224, 236);
const MUTED: Color32 = Color32::from_rgb(140, 136, 160);
const CYAN: Color32 = Color32::from_rgb(70, 232, 255);
const MAGENTA: Color32 = Color32::from_rgb(255, 46, 154);
const YELLOW: Color32 = Color32::from_rgb(239, 233, 74);
const GREEN: Color32 = Color32::from_rgb(80, 230, 150);
const RED: Color32 = Color32::from_rgb(255, 77, 94);

#[cfg(windows)]
mod win {
    #[link(name = "kernel32")]
    extern "system" {
        pub fn CreateMutexW(a: *const u8, own: i32, name: *const u16) -> isize;
        pub fn GetLastError() -> u32;
        pub fn SetLastError(e: u32);
    }
    #[link(name = "shell32")]
    extern "system" {
        pub fn ShellExecuteW(h: isize, op: *const u16, file: *const u16, params: *const u16, dir: *const u16, show: i32) -> isize;
    }
    pub fn w(s: &str) -> Vec<u16> { s.encode_utf16().chain(std::iter::once(0)).collect() }
}

fn open_url(url: &str) {
    #[cfg(windows)] unsafe { win::ShellExecuteW(0, win::w("open").as_ptr(), win::w(url).as_ptr(), std::ptr::null(), std::ptr::null(), 1); }
    #[cfg(not(windows))] {
        let opener = if cfg!(target_os = "macos") { "open" } else { "xdg-open" };
        if let Ok(mut c) = Command::new(opener).arg(url).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn() { std::thread::spawn(move || c.wait()); }
    }
}

// ---------------------------------------------------------------- server
fn exe_dir() -> PathBuf { std::env::current_exe().ok().and_then(|p| p.parent().map(Path::to_path_buf)).unwrap_or_default() }
fn app_dir() -> PathBuf {
    if let Ok(d) = std::env::var("DUET_APP_DIR") { return PathBuf::from(d); }
    let b = exe_dir();
    for c in [b.join("app"), b.join("resources").join("app"), b.join("..")] { if c.join("server").join("index.js").exists() { return c; } }
    b
}
fn node_exe() -> PathBuf {
    if let Ok(n) = std::env::var("DUET_NODE") { return PathBuf::from(n); }
    let b = exe_dir();
    let n = if cfg!(windows) { "node.exe" } else { "node" };
    for c in [b.join("node").join(n), b.join("..").join("node").join(n)] { if c.exists() { return c; } }
    PathBuf::from("node")
}
fn data_root() -> PathBuf {
    if let Ok(d) = std::env::var("DUET_GRID_DATA") { return PathBuf::from(d); }
    if cfg!(not(windows)) { return xdg_data(std::env::var("XDG_DATA_HOME").ok(), std::env::var("HOME").ok()); }
    exe_dir().ancestors().last().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("C:\\")).join("Duet Matrix Grid Data")
}
/// Linux: $XDG_DATA_HOME/duet-matrix, else ~/.local/share/duet-matrix (the same folder as server/platform.js).
fn xdg_data(xdg: Option<String>, home: Option<String>) -> PathBuf {
    match xdg.filter(|d| d.starts_with('/')) { Some(d) => PathBuf::from(d), None => PathBuf::from(home.unwrap_or_else(|| "/tmp".into())).join(".local").join("share") }.join("duet-matrix")
}
fn up(port: u16) -> bool { TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), Duration::from_millis(300)).is_ok() }
fn start_server(port: u16) -> Option<Child> {
    let (app, data) = (app_dir(), data_root());
    let _ = std::fs::create_dir_all(data.join("data"));
    let mut c = Command::new(node_exe());
    c.arg(app.join("server").join("index.js")).current_dir(&app).env("PORT", port.to_string()).env("DUET_DATA", data.join("data"))
        .env_remove("ELECTRON_RUN_AS_NODE").stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    #[cfg(windows)] { use std::os::windows::process::CommandExt; c.creation_flags(0x0800_0000); }
    c.spawn().ok()
}

// ---------------------------------------------------------------- http
#[derive(Clone)]
struct Api { base: String }
impl Api {
    fn parse(r: Result<ureq::Response, ureq::Error>) -> Result<Value, String> {
        match r {
            Ok(resp) => serde_json::from_str(&resp.into_string().map_err(|e| e.to_string())?).map_err(|e| e.to_string()),
            Err(ureq::Error::Status(code, resp)) => {
                let t = resp.into_string().unwrap_or_default();
                let msg = serde_json::from_str::<Value>(&t).ok().and_then(|v| v["error"].as_str().map(String::from)).unwrap_or(t);
                Err(format!("{code}: {msg}"))
            }
            Err(e) => Err(e.to_string()),
        }
    }
    fn get(&self, p: &str) -> Result<Value, String> { Self::parse(ureq::get(&format!("{}{}", self.base, p)).timeout(Duration::from_secs(20)).call()) }
    fn post(&self, p: &str, body: &Value) -> Result<Value, String> {
        Self::parse(ureq::post(&format!("{}{}", self.base, p)).timeout(Duration::from_secs(300)).set("Content-Type", "application/json").send_string(&body.to_string()))
    }
    fn del(&self, p: &str) -> Result<Value, String> { Self::parse(ureq::delete(&format!("{}{}", self.base, p)).timeout(Duration::from_secs(20)).call()) }
}

// ---------------------------------------------------------------- state
#[derive(Clone)]
struct Msg { user: bool, text: String, meta: String, failed: bool, at: String }

#[derive(Default)]
struct Shared {
    health: Value, engine: Value, guard: Value, settings: Value,
    chat: Vec<Msg>, busy: bool, task: Option<String>, conv: Option<String>, chat_id: Option<String>, working: String,
    past: Vec<(String, String)>,
    models: Vec<(String, String, f64)>,
    mem: Vec<Value>, mem_note: String,
    toast: Option<(String, Instant, bool)>,
}

#[derive(PartialEq, Clone, Copy)]
enum View { Chat, Models, Memory, Settings }

struct App {
    api: Api, port: u16, s: Arc<Mutex<Shared>>, view: View,
    input: String, mem_q: String, edit: Option<(String, String)>, confirm_forget: Option<String>, helper_path: String,
    server: Option<Child>, started_at: Instant, focused: bool,
}

fn now_hhmm() -> String {
    let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
    format!("{:02}:{:02}", (t / 3600) % 24, (t / 60) % 60)
}
fn uid() -> String { format!("{:x}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(1) & 0xffff_ffff_ffff) }

impl App {
    fn new(cc: &eframe::CreationContext<'_>, port: u16, server: Option<Child>) -> App {
        style(&cc.egui_ctx);
        let api = Api { base: format!("http://127.0.0.1:{port}") };
        let s = Arc::new(Mutex::new(Shared::default()));
        // status every 4 s (three small GETs), repaint only when something changed
        { let (api, s, ctx) = (api.clone(), s.clone(), cc.egui_ctx.clone());
          std::thread::spawn(move || loop {
              let h = api.get("/api/health").unwrap_or(Value::Null);
              let e = api.get("/api/engine").unwrap_or(Value::Null);
              let g = api.get("/api/guard").unwrap_or(Value::Null);
              let changed = { let mut st = s.lock().unwrap(); let c = st.health != h || st.engine["state"] != e["state"] || st.guard["running"] != g["running"]; st.health = h; st.engine = e; st.guard = g; c };
              if changed { ctx.request_repaint(); }
              std::thread::sleep(Duration::from_secs(4));
          }); }
        let app = App { api, port, s, view: View::Chat, input: String::new(), mem_q: String::new(), edit: None, confirm_forget: None, helper_path: String::new(), server, started_at: Instant::now(), focused: false };
        app.load_settings(&cc.egui_ctx); app.load_past(&cc.egui_ctx);
        app
    }
    fn bg<F: FnOnce(&Api, &Arc<Mutex<Shared>>) + Send + 'static>(&self, ctx: &egui::Context, f: F) {
        let (api, s, ctx) = (self.api.clone(), self.s.clone(), ctx.clone());
        std::thread::spawn(move || { f(&api, &s); ctx.request_repaint(); });
    }
    fn toast(s: &Arc<Mutex<Shared>>, m: impl Into<String>, err: bool) { s.lock().unwrap().toast = Some((m.into(), Instant::now(), err)); }
    fn load_settings(&self, ctx: &egui::Context) { self.bg(ctx, |api, s| { if let Ok(v) = api.get("/api/mind") { s.lock().unwrap().settings = v["settings"].clone(); } }); }
    fn load_past(&self, ctx: &egui::Context) {
        self.bg(ctx, |api, s| {
            if let Ok(v) = api.get("/api/chats") {
                let past = v["items"].as_array().map(|a| a.iter().take(40).map(|c| (c["id"].as_str().unwrap_or("").to_string(), c["title"].as_str().unwrap_or("(chat)").to_string())).collect()).unwrap_or_default();
                s.lock().unwrap().past = past;
            }
        });
    }
    fn load_models(&self, ctx: &egui::Context) {
        self.bg(ctx, |api, s| {
            if let Ok(v) = api.get("/api/models/scan") {
                let m = v["discovered"].as_array().map(|a| a.iter().map(|x| (x["path"].as_str().unwrap_or("").to_string(), x["label"].as_str().unwrap_or("").to_string(), x["sizeGb"].as_f64().unwrap_or(0.0))).collect()).unwrap_or_default();
                s.lock().unwrap().models = m;
            }
        });
    }
    fn load_memory(&self, ctx: &egui::Context, q: String) {
        self.bg(ctx, move |api, s| {
            let t0 = Instant::now();
            let r = if q.trim().is_empty() { api.get("/api/memory") } else { api.post("/api/memory/search", &json!({ "q": q, "n": 40 })) };
            let mut st = s.lock().unwrap();
            match r {
                Ok(v) => { let items: Vec<Value> = v["items"].as_array().cloned().unwrap_or_default(); st.mem_note = format!("{} shown · {} ms", items.len().min(300), t0.elapsed().as_millis()); st.mem = items.into_iter().take(300).collect(); }
                Err(e) => st.mem_note = e,
            }
        });
    }

    fn thread_json(chat: &[Msg]) -> Value {
        Value::Array(chat.iter().map(|m| if m.user { json!({ "id": uid(), "role": "user", "text": m.text, "at": m.at }) }
            else { json!({ "id": uid(), "role": "ai", "lane": "A", "model": "SERAVEX", "color": "var(--cyan)", "text": m.text, "at": m.at, "failed": m.failed }) }).collect())
    }

    fn send(&mut self, ctx: &egui::Context) {
        let text = self.input.trim().to_string();
        if text.is_empty() { return; }
        self.input.clear();
        let (history, conv) = {
            let mut st = self.s.lock().unwrap();
            if st.busy { return; }
            let h: Vec<Value> = st.chat.iter().filter(|m| !m.failed).rev().take(60).collect::<Vec<_>>().into_iter().rev()
                .map(|m| json!({ "role": if m.user { "user" } else { "assistant" }, "content": m.text })).collect();
            if st.conv.is_none() { st.conv = Some(format!("c{}", uid())); }
            st.chat.push(Msg { user: true, text: text.clone(), meta: String::new(), failed: false, at: now_hhmm() });
            st.chat.push(Msg { user: false, text: String::new(), meta: String::new(), failed: false, at: now_hhmm() });
            st.busy = true; st.working.clear();
            (h, st.conv.clone())
        };
        self.bg(ctx, move |api, s| {
            let t0 = Instant::now();
            let set_last = |s: &Arc<Mutex<Shared>>, f: &dyn Fn(&mut Msg)| { if let Some(m) = s.lock().unwrap().chat.last_mut() { f(m); } };
            match api.post("/api/agent/chat", &json!({ "text": text, "history": history, "conv": conv })) {
                Err(e) => set_last(s, &|m| { m.text = format!("link error — {e}"); m.failed = true; }),
                Ok(v) => {
                    let id = v["task"]["id"].as_str().unwrap_or("").to_string();
                    s.lock().unwrap().task = Some(id.clone());
                    let mut first: Option<u128> = None;
                    loop {
                        std::thread::sleep(Duration::from_millis(120));
                        let Ok(t) = api.get(&format!("/api/tasks/{id}")) else { continue };
                        let t = &t["task"];
                        let out = t["output"].as_str().unwrap_or("").to_string();
                        if first.is_none() && !out.is_empty() { first = Some(t0.elapsed().as_millis()); }
                        let status = t["status"].as_str().unwrap_or("");
                        let calls = t["toolCalls"].as_u64().unwrap_or(0);
                        let think = t["trace"]["think"].as_bool().unwrap_or(false);
                        {
                            let mut st = s.lock().unwrap();
                            st.working = format!("{}{}{} tool call{}", t["note"].as_str().filter(|n| !n.is_empty()).map(|n| format!("{n} · ")).unwrap_or_default(), if think { "thinking · " } else { "" }, calls, if calls == 1 { "" } else { "s" });
                            if let Some(m) = st.chat.last_mut() {
                                if !out.is_empty() { m.text = out.clone(); }
                                if status != "running" && status != "queued" {
                                    if m.text.is_empty() { m.text = t["error"].as_str().map(|e| format!("> {e}")).unwrap_or("(no answer)".into()); }
                                    m.failed = status == "failed";
                                    m.meta = format!("{:.1} s{}{}{}", t0.elapsed().as_secs_f64(), first.map(|f| format!(" · first text {f} ms")).unwrap_or_default(),
                                        if calls > 0 { format!(" · {calls} tools") } else { String::new() }, if think { " · thought first" } else { "" });
                                }
                            }
                        }
                        if status != "running" && status != "queued" { break; }
                    }
                }
            }
            let (thread, id) = { let mut st = s.lock().unwrap(); st.busy = false; st.task = None; (App::thread_json(&st.chat), st.chat_id.clone()) };
            if let Ok(r) = api.post("/api/chats", &json!({ "id": id, "thread": thread })) { if let Some(i) = r["id"].as_str() { s.lock().unwrap().chat_id = Some(i.to_string()); } }
        });
    }
    fn stop(&self, ctx: &egui::Context) {
        let id = self.s.lock().unwrap().task.clone();
        if let Some(id) = id { self.bg(ctx, move |api, _| { let _ = api.post(&format!("/api/tasks/{id}/stop"), &json!({})); }); }
    }
    fn new_chat(&mut self, ctx: &egui::Context) {
        let (thread, id, had) = { let st = self.s.lock().unwrap(); (App::thread_json(&st.chat), st.chat_id.clone(), st.chat.iter().any(|m| m.user)) };
        { let mut st = self.s.lock().unwrap(); st.chat.clear(); st.chat_id = None; st.conv = None; }
        if had {
            self.bg(ctx, move |api, s| {
                let _ = api.post("/api/chats", &json!({ "id": id, "thread": thread.clone() }));
                if let Ok(r) = api.post("/api/mind/episode", &json!({ "thread": thread, "source": "main" })) {
                    if let Some(t) = r["memory"]["text"].as_str() { App::toast(s, format!("remembered: {t}"), false); }
                }
            });
            self.load_past(ctx);
        }
    }
    fn open_past(&mut self, ctx: &egui::Context, id: String) {
        self.bg(ctx, move |api, s| {
            if let Ok(v) = api.get("/api/chats") {
                if let Some(c) = v["items"].as_array().and_then(|a| a.iter().find(|c| c["id"].as_str() == Some(&id))) {
                    let chat: Vec<Msg> = c["thread"].as_array().map(|a| a.iter().filter(|t| t["text"].is_string()).map(|t| Msg {
                        user: t["role"] == "user", text: t["text"].as_str().unwrap_or("").to_string(), meta: String::new(), failed: t["failed"].as_bool().unwrap_or(false), at: t["at"].as_str().unwrap_or("").to_string() }).collect()).unwrap_or_default();
                    let mut st = s.lock().unwrap(); st.chat = chat; st.chat_id = Some(id.clone()); st.conv = Some(format!("c{id}"));
                }
            }
        });
    }
}


fn style(ctx: &egui::Context) {
    // the system's own fonts. Windows: Segoe UI for text, Segoe UI Symbol for the marks the default font lacks.
    // Linux: Noto or DejaVu where the distribution puts them; egui's built-in font covers whatever is missing.
    #[cfg(windows)]
    const FONTS: &[(&str, &str, bool)] = &[("segoe", "C:\\Windows\\Fonts\\segoeui.ttf", true), ("symbols", "C:\\Windows\\Fonts\\seguisym.ttf", false), ("emoji", "C:\\Windows\\Fonts\\seguiemj.ttf", false)];
    #[cfg(not(windows))]
    const FONTS: &[(&str, &str, bool)] = &[
        ("dejavu", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", true), ("dejavu", "/usr/share/fonts/TTF/DejaVuSans.ttf", true), ("dejavu", "/usr/share/fonts/dejavu-sans-fonts/DejaVuSans.ttf", true),
        ("noto", "/usr/share/fonts/truetype/noto/NotoSans-Regular.ttf", true), ("noto", "/usr/share/fonts/noto/NotoSans-Regular.ttf", true), ("noto", "/usr/share/fonts/google-noto/NotoSans-Regular.ttf", true),
        ("symbols", "/usr/share/fonts/truetype/noto/NotoSansSymbols2-Regular.ttf", false), ("symbols", "/usr/share/fonts/noto/NotoSansSymbols2-Regular.ttf", false)];
    let mut fonts = egui::FontDefinitions::default();
    for &(name, file, first) in FONTS {
        if let Ok(b) = std::fs::read(file) {
            fonts.font_data.insert(name.to_string(), egui::FontData::from_owned(b));
            for fam in [egui::FontFamily::Proportional, egui::FontFamily::Monospace] {
                let list = fonts.families.entry(fam.clone()).or_default();
                if first && fam == egui::FontFamily::Proportional { list.insert(0, name.to_string()); } else { list.push(name.to_string()); }
            }
        }
    }
    ctx.set_fonts(fonts);
    let mut v = egui::Visuals::dark();
    v.panel_fill = BG; v.window_fill = PANEL; v.extreme_bg_color = Color32::from_rgb(14, 13, 19); v.faint_bg_color = PANEL;
    v.override_text_color = Some(TEXT);
    v.hyperlink_color = CYAN;
    v.selection.bg_fill = Color32::from_rgba_unmultiplied(70, 232, 255, 60); v.selection.stroke = Stroke::new(1.0_f32, CYAN);
    v.widgets.noninteractive.bg_fill = PANEL; v.widgets.noninteractive.bg_stroke = Stroke::new(1.0_f32, LINE);
    v.widgets.inactive.bg_fill = PANEL2; v.widgets.inactive.weak_bg_fill = PANEL2; v.widgets.inactive.bg_stroke = Stroke::new(1.0_f32, LINE);
    v.widgets.hovered.bg_fill = Color32::from_rgb(44, 42, 60); v.widgets.hovered.weak_bg_fill = Color32::from_rgb(44, 42, 60); v.widgets.hovered.bg_stroke = Stroke::new(1.0_f32, CYAN);
    v.widgets.active.bg_fill = Color32::from_rgb(30, 70, 84); v.widgets.active.bg_stroke = Stroke::new(1.0_f32, CYAN);
    for w in [&mut v.widgets.noninteractive, &mut v.widgets.inactive, &mut v.widgets.hovered, &mut v.widgets.active, &mut v.widgets.open] { w.rounding = egui::Rounding::same(7.0); }
    v.window_rounding = egui::Rounding::same(10.0);
    ctx.set_visuals(v);
    ctx.style_mut(|s| { s.spacing.item_spacing = Vec2::new(8.0, 7.0); s.spacing.button_padding = Vec2::new(10.0, 5.0); s.text_styles.iter_mut().for_each(|(_, f)| f.size *= 1.08); });
}

/// Markdown, lightly: code fences in a mono frame, headings, bullets, bold markers removed.
fn md(ui: &mut egui::Ui, text: &str) {
    for (i, part) in text.split("```").enumerate() {
        if i % 2 == 1 {
            let code = part.split_once('\n').map(|(first, rest)| if first.trim().chars().all(|c| c.is_alphanumeric() || c == '+' || c == '#') { rest } else { part }).unwrap_or(part);
            egui::Frame::none().fill(Color32::from_rgb(12, 11, 17)).rounding(6.0).stroke(Stroke::new(1.0_f32, LINE)).inner_margin(egui::Margin::same(8.0)).show(ui, |ui| {
                ui.add(egui::Label::new(RichText::new(code.trim_end()).monospace().color(Color32::from_rgb(190, 240, 255))).selectable(true));
            });
            continue;
        }
        for line in part.lines() {
            let l = line.trim_end();
            if l.trim().is_empty() { ui.add_space(2.0); continue; }
            let clean = |s: &str| s.replace("**", "").replace('`', "");
            if let Some(h) = l.strip_prefix("### ").or_else(|| l.strip_prefix("## ")).or_else(|| l.strip_prefix("# ")) {
                ui.label(RichText::new(clean(h)).strong().size(16.0).color(CYAN));
            } else if let Some(b) = l.trim_start().strip_prefix("- ").or_else(|| l.trim_start().strip_prefix("* ")) {
                ui.horizontal_wrapped(|ui| { ui.label(RichText::new("•").color(MAGENTA)); ui.label(clean(b)); });
            } else if let Some(q) = l.strip_prefix("> ") {
                ui.label(RichText::new(clean(q)).italics().color(MUTED));
            } else {
                ui.label(clean(l));
            }
        }
    }
}

fn chip(ui: &mut egui::Ui, t: &str, c: Color32) {
    egui::Frame::none().stroke(Stroke::new(1.0_f32, c)).rounding(9.0).inner_margin(egui::Margin::symmetric(7.0, 1.0)).show(ui, |ui| { ui.label(RichText::new(t).size(11.5).color(c)); });
}

const WEB: [(&str, &str); 13] = [("duet", "Duet A/B"), ("seravex", "SERAVEX"), ("hardware", "Hardware"), ("workbench", "Workbench"), ("artifacts", "Artifacts"), ("skills", "Skills"), ("forge", "Forge"),
    ("station", "Station"), ("galaxy", "Galaxy"), ("evolution", "Evolution"), ("matrix", "Matrix (every setting)"), ("security", "Security"), ("usage", "Usage")];

impl eframe::App for App {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        // while a reply streams, look again in a moment; otherwise nothing redraws until something happens
        if self.s.lock().unwrap().busy { ctx.request_repaint_after(Duration::from_millis(120)); }

        egui::SidePanel::left("rail").exact_width(196.0).frame(egui::Frame::none().fill(Color32::from_rgb(15, 14, 21)).inner_margin(egui::Margin::same(12.0))).show(ctx, |ui| {
            ui.label(RichText::new("DUET MATRIX").strong().size(17.0).color(CYAN));
            ui.label(RichText::new("GRID · native").size(11.0).color(MUTED));
            ui.add_space(14.0);
            for (v, name) in [(View::Chat, "Chat"), (View::Models, "Models"), (View::Memory, "Memory"), (View::Settings, "Settings")] {
                let sel = self.view == v;
                let b = ui.add_sized([172.0, 30.0], egui::SelectableLabel::new(sel, RichText::new(name).size(14.5).color(if sel { CYAN } else { TEXT })));
                if b.clicked() && !sel {
                    self.view = v;
                    match v { View::Models => self.load_models(ctx), View::Memory => self.load_memory(ctx, self.mem_q.clone()), View::Settings => self.load_settings(ctx), View::Chat => self.load_past(ctx) }
                }
            }
            ui.add_space(16.0);
            ui.label(RichText::new("// IN THE WEB VIEW").size(11.0).color(MAGENTA));
            egui::ScrollArea::vertical().id_salt("webl").show(ui, |ui| {
                for (id, name) in WEB {
                    if ui.add(egui::Label::new(RichText::new(name).color(MUTED)).sense(egui::Sense::click())).on_hover_text("opens in your browser").clicked() {
                        open_url(&format!("http://127.0.0.1:{}/#{id}", self.port));
                    }
                }
            });
        });

        // top bar: the model and the CPU helper, at a glance
        egui::TopBottomPanel::top("top").frame(egui::Frame::none().fill(BG).inner_margin(egui::Margin::symmetric(16.0, 9.0)).stroke(Stroke::new(1.0_f32, LINE))).show(ctx, |ui| {
            let st = self.s.lock().unwrap();
            ui.horizontal(|ui| {
                let state = st.engine["state"].as_str().unwrap_or(if st.health.is_null() { "offline" } else { "idle" });
                let c = match state { "ready" => GREEN, "loading" => YELLOW, "error" | "offline" => RED, _ => MUTED };
                ui.label(RichText::new("●").color(c));
                ui.label(RichText::new(st.health["model"].as_str().unwrap_or("no model loaded")).strong());
                ui.label(RichText::new(format!("GPU · {state}")).color(MUTED).size(12.0));
                ui.separator();
                let gm = st.guard["model"].as_str().unwrap_or("");
                let gname = Path::new(gm).file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
                ui.label(RichText::new("●").color(if st.guard["running"].as_bool() == Some(true) { GREEN } else { MUTED }));
                ui.label(RichText::new(if gname.is_empty() { "no CPU helper".to_string() } else { format!("CPU helper · {}", gname) }).size(12.5).color(MUTED));
                if let Some((t, at, err)) = &st.toast {
                    if at.elapsed() < Duration::from_secs(6) { ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| { ui.label(RichText::new(t).color(if *err { RED } else { YELLOW }).size(12.5)); }); }
                }
            });
        });

        match self.view {
            View::Chat => self.chat_view(ctx),
            View::Models => self.models_view(ctx),
            View::Memory => self.memory_view(ctx),
            View::Settings => self.settings_view(ctx),
        }
        let _ = self.started_at;
    }

    fn on_exit(&mut self, _gl: Option<&eframe::glow::Context>) {
        // stop the server we started (it stops its own engine and helper children first)
        if let Some(mut c) = self.server.take() {
            let _ = ureq::post(&format!("{}/api/shutdown", self.api.base)).timeout(Duration::from_millis(900)).call();
            let t = Instant::now();
            while t.elapsed() < Duration::from_millis(2500) { if let Ok(Some(_)) = c.try_wait() { return; } std::thread::sleep(Duration::from_millis(50)); }
            let _ = c.kill();
        }
    }
}

impl App {
    fn chat_view(&mut self, ctx: &egui::Context) {
        let busy = self.s.lock().unwrap().busy;
        egui::TopBottomPanel::bottom("composer").frame(egui::Frame::none().fill(BG).inner_margin(egui::Margin::symmetric(16.0, 10.0))).show(ctx, |ui| {
            egui::Frame::none().fill(PANEL).stroke(Stroke::new(1.0_f32, if busy { MAGENTA } else { LINE })).rounding(10.0).inner_margin(egui::Margin::same(10.0)).show(ui, |ui| {
                let name = self.s.lock().unwrap().settings["agent_name"].as_str().unwrap_or("SERAVEX").to_string();
                let r = ui.add(egui::TextEdit::multiline(&mut self.input).desired_rows(2).desired_width(f32::INFINITY).frame(false)
                    .hint_text(format!("Message {name}…   Enter to send · Shift+Enter for a new line")));
                if !self.focused { r.request_focus(); self.focused = true; }
                let enter = ui.input(|i| i.key_pressed(egui::Key::Enter) && !i.modifiers.shift);
                if r.has_focus() && enter && !busy { while self.input.ends_with('\n') { self.input.pop(); } self.send(ctx); }
                ui.horizontal(|ui| {
                    let st = self.s.lock().unwrap();
                    if st.busy { ui.label(RichText::new(format!("{name} is working · {}", st.working)).color(MAGENTA).size(12.0)); }
                    drop(st);
                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                        if busy { if ui.button(RichText::new("■ Stop").color(RED)).clicked() { self.stop(ctx); } }
                        else if ui.button(RichText::new("Send ➤").color(CYAN)).clicked() { self.send(ctx); }
                    });
                });
            });
        });
        egui::CentralPanel::default().frame(egui::Frame::none().fill(BG).inner_margin(egui::Margin::symmetric(18.0, 12.0))).show(ctx, |ui| {
            ui.horizontal(|ui| {
                ui.label(RichText::new("Chat").size(22.0).strong());
                chip(ui, "AGENT · memory + skills + tools", CYAN);
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    if ui.button("＋ New chat").on_hover_text("Save this chat to memory and start fresh").clicked() { self.new_chat(ctx); }
                    let past = self.s.lock().unwrap().past.clone();
                    let mut pick: Option<String> = None;
                    egui::ComboBox::from_id_salt("past").selected_text("Past chats").width(220.0).show_ui(ui, |ui| {
                        for (id, title) in &past { if ui.selectable_label(false, title.chars().take(48).collect::<String>()).clicked() { pick = Some(id.clone()); } }
                    });
                    if let Some(id) = pick { self.open_past(ctx, id); }
                });
            });
            ui.add_space(6.0);
            let chat = self.s.lock().unwrap().chat.clone();
            egui::ScrollArea::vertical().stick_to_bottom(true).auto_shrink([false; 2]).show(ui, |ui| {
                if chat.is_empty() {
                    ui.add_space(60.0);
                    ui.vertical_centered(|ui| { ui.label(RichText::new("What do you want to do?").size(22.0)); ui.label(RichText::new("Your agent answers with your memory, skills and tools.").color(MUTED)); });
                }
                for m in &chat {
                    let (fill, edge, who) = if m.user { (PANEL2, LINE, "YOU") } else { (PANEL, if m.failed { RED } else { CYAN }, "SERAVEX") };
                    egui::Frame::none().fill(fill).stroke(Stroke::new(1.0_f32, edge)).rounding(10.0).inner_margin(egui::Margin::same(12.0)).show(ui, |ui| {
                        ui.set_width(ui.available_width());
                        ui.horizontal(|ui| {
                            ui.label(RichText::new(who).size(11.0).strong().color(if m.user { YELLOW } else { CYAN }));
                            ui.label(RichText::new(&m.at).size(11.0).color(MUTED));
                            if !m.meta.is_empty() { ui.label(RichText::new(&m.meta).size(11.0).color(MUTED)); }
                        });
                        if m.text.is_empty() { ui.label(RichText::new("…").color(MAGENTA)); } else { md(ui, &m.text); }
                    });
                    ui.add_space(4.0);
                }
            });
        });
    }

    fn models_view(&mut self, ctx: &egui::Context) {
        egui::CentralPanel::default().frame(egui::Frame::none().fill(BG).inner_margin(egui::Margin::symmetric(18.0, 12.0))).show(ctx, |ui| {
            ui.horizontal(|ui| { ui.label(RichText::new("Models").size(22.0).strong()); if ui.button("↻ Rescan").clicked() { self.load_models(ctx); } });
            let (engine, guard, models) = { let st = self.s.lock().unwrap(); (st.engine.clone(), st.guard.clone(), st.models.clone()) };
            egui::Frame::none().fill(PANEL).stroke(Stroke::new(1.0_f32, LINE)).rounding(10.0).inner_margin(egui::Margin::same(12.0)).show(ui, |ui| {
                ui.set_width(ui.available_width());
                ui.label(RichText::new("// GPU · DUET CORE").size(11.0).color(MAGENTA));
                ui.horizontal(|ui| {
                    ui.label(RichText::new(engine["model"].as_str().map(|p| Path::new(p).file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_default()).unwrap_or("nothing loaded".into())).strong());
                    chip(ui, engine["state"].as_str().unwrap_or("idle"), if engine["state"] == "ready" { GREEN } else { YELLOW });
                    if engine["state"] == "ready" && ui.button(RichText::new("Unload").color(RED)).clicked() {
                        self.bg(ctx, |api, s| { match api.post("/api/engine/unload", &json!({})) { Ok(_) => App::toast(s, "model unloaded", false), Err(e) => App::toast(s, e, true) } });
                    }
                });
                ui.add_space(6.0);
                ui.label(RichText::new("// CPU HELPER · DUET RUST ENGINE").size(11.0).color(MAGENTA));
                ui.horizontal(|ui| {
                    ui.label(guard["model"].as_str().map(|p| Path::new(p).file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default()).unwrap_or("none".into()));
                    chip(ui, if guard["running"].as_bool() == Some(true) { "running" } else { "starts when needed" }, if guard["running"].as_bool() == Some(true) { GREEN } else { MUTED });
                });
                ui.horizontal(|ui| {
                    ui.add(egui::TextEdit::singleline(&mut self.helper_path).desired_width(520.0).hint_text("another .gguf for the CPU helper"));
                    if ui.button("Use as helper").clicked() && self.helper_path.to_lowercase().ends_with(".gguf") {
                        let p = self.helper_path.clone();
                        self.bg(ctx, move |api, s| { match api.post("/api/engines/load", &json!({ "model": p, "place": "cpu" })) { Ok(_) => App::toast(s, "CPU helper switched", false), Err(e) => App::toast(s, e, true) } });
                    }
                });
            });
            ui.add_space(8.0);
            ui.label(RichText::new("// ON THIS PC").size(11.0).color(MAGENTA));
            egui::ScrollArea::vertical().auto_shrink([false; 2]).show(ui, |ui| {
                if models.is_empty() { ui.label(RichText::new("scanning…").color(MUTED)); }
                egui::Grid::new("models").striped(true).num_columns(3).spacing([14.0, 8.0]).show(ui, |ui| {
                    for (path, label, gb) in &models {
                        ui.label(label).on_hover_text(path);
                        ui.label(RichText::new(format!("{gb:.1} GB")).color(MUTED));
                        ui.horizontal(|ui| {
                            if ui.button(RichText::new("Load").color(CYAN)).on_hover_text("on the engine that runs it best").clicked() {
                                let p = path.clone();
                                self.bg(ctx, move |api, s| { App::toast(s, "loading…", false); match api.post("/api/engines/load", &json!({ "model": p, "place": "auto" })) { Ok(_) => {}, Err(e) => App::toast(s, e, true) } });
                            }
                            if ui.button("CPU helper").on_hover_text("run it on the CPU as the helper model").clicked() { self.helper_path = path.clone(); }
                        });
                        ui.end_row();
                    }
                });
            });
        });
    }

    fn memory_view(&mut self, ctx: &egui::Context) {
        egui::CentralPanel::default().frame(egui::Frame::none().fill(BG).inner_margin(egui::Margin::symmetric(18.0, 12.0))).show(ctx, |ui| {
            ui.horizontal(|ui| {
                ui.label(RichText::new("Memory").size(22.0).strong());
                let r = ui.add(egui::TextEdit::singleline(&mut self.mem_q).desired_width(360.0).hint_text("search what it remembers"));
                if (r.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter))) || ui.button("Search").clicked() { self.load_memory(ctx, self.mem_q.clone()); }
                if ui.button("All").clicked() { self.mem_q.clear(); self.load_memory(ctx, String::new()); }
                if ui.button("Consolidate now").on_hover_text("turn recent episodes into durable knowledge").clicked() {
                    self.bg(ctx, |api, s| { match api.post("/api/memory/cycle", &json!({})) { Ok(v) => App::toast(s, format!("consolidated {} · facts {}", v["consolidated"], v["facts"]), false), Err(e) => App::toast(s, e, true) } });
                }
                ui.label(RichText::new(self.s.lock().unwrap().mem_note.clone()).color(MUTED).size(12.0));
            });
            ui.add_space(6.0);
            let items = self.s.lock().unwrap().mem.clone();
            let mut reload = false;
            egui::ScrollArea::vertical().auto_shrink([false; 2]).show(ui, |ui| {
                for m in &items {
                    let id = m["id"].as_str().unwrap_or("").to_string();
                    egui::Frame::none().fill(PANEL).stroke(Stroke::new(1.0_f32, LINE)).rounding(8.0).inner_margin(egui::Margin::same(9.0)).show(ui, |ui| {
                        ui.set_width(ui.available_width());
                        ui.horizontal(|ui| {
                            let t = m["type"].as_str().unwrap_or("fact");
                            chip(ui, t, match t { "preference" => YELLOW, "skill" | "procedural" => GREEN, "episode" => MUTED, _ => CYAN });
                            let v = m["verification"].as_str().unwrap_or("");
                            chip(ui, v, if v == "owner_confirmed" || v == "tool_verified" { GREEN } else { MUTED });
                            ui.label(RichText::new(m["at"].as_str().unwrap_or("").chars().take(10).collect::<String>()).size(11.0).color(MUTED));
                            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                                if self.confirm_forget.as_deref() == Some(&id) {
                                    if ui.button(RichText::new("Forget it").color(RED)).clicked() {
                                        let i2 = id.clone();
                                        self.bg(ctx, move |api, s| { match api.del(&format!("/api/memory/{i2}")) { Ok(_) => App::toast(s, "forgotten", false), Err(e) => App::toast(s, e, true) } });
                                        self.confirm_forget = None; reload = true;
                                    }
                                    if ui.button("Keep").clicked() { self.confirm_forget = None; }
                                } else {
                                    if ui.small_button("Forget").clicked() { self.confirm_forget = Some(id.clone()); }
                                    if ui.small_button("Correct").clicked() { self.edit = Some((id.clone(), m["text"].as_str().unwrap_or("").to_string())); }
                                }
                            });
                        });
                        if self.edit.as_ref().map(|e| e.0 == id).unwrap_or(false) {
                            let mut save = false; let mut cancel = false;
                            if let Some((_, txt)) = self.edit.as_mut() {
                                ui.add(egui::TextEdit::multiline(txt).desired_rows(2).desired_width(f32::INFINITY));
                                ui.horizontal(|ui| { save = ui.button(RichText::new("Save correction").color(CYAN)).clicked(); cancel = ui.button("Cancel").clicked(); });
                            }
                            if save {
                                let (i2, t2) = self.edit.take().unwrap();
                                self.bg(ctx, move |api, s| { match api.post(&format!("/api/memory/{i2}/correct"), &json!({ "text": t2 })) { Ok(_) => App::toast(s, "corrected · the old version is kept as history", false), Err(e) => App::toast(s, e, true) } });
                                reload = true;
                            }
                            if cancel { self.edit = None; }
                        } else {
                            ui.label(m["text"].as_str().unwrap_or(""));
                        }
                    });
                    ui.add_space(3.0);
                }
            });
            if reload { let q = self.mem_q.clone(); let (api, s, c2) = (self.api.clone(), self.s.clone(), ctx.clone()); std::thread::spawn(move || { std::thread::sleep(Duration::from_millis(400)); let _ = (api, s); c2.request_repaint(); }); self.load_memory(ctx, q); }
        });
    }

    fn settings_view(&mut self, ctx: &egui::Context) {
        egui::CentralPanel::default().frame(egui::Frame::none().fill(BG).inner_margin(egui::Margin::symmetric(18.0, 12.0))).show(ctx, |ui| {
            ui.label(RichText::new("Settings").size(22.0).strong());
            ui.label(RichText::new("The most used switches. Every setting: Matrix (web view).").color(MUTED));
            ui.add_space(8.0);
            let mut st = self.s.lock().unwrap().settings.clone();
            let mut changed: Option<(String, Value)> = None;
            let groups: [(&str, &[(&str, &str, &str)]); 3] = [
                ("// THINKING", &[("think_auto", "Think when it helps", "bool"), ("think", "Always think", "bool"), ("think_budget", "Thinking budget (tokens)", "num")]),
                ("// MEMORY", &[("remember_turns", "Learn as we talk", "bool"), ("working_keep", "Recent turns word for word", "num"), ("recall_depth", "Memories per message", "num"), ("episodes", "Store episodes on New chat", "bool")]),
                ("// AGENT", &[("agent_temp", "Agent temperature", "float"), ("skills_auto", "Use skills automatically", "bool"), ("skills_inject", "Skills per request", "num")]),
            ];
            for (title, items) in groups {
                egui::Frame::none().fill(PANEL).stroke(Stroke::new(1.0_f32, LINE)).rounding(10.0).inner_margin(egui::Margin::same(12.0)).show(ui, |ui| {
                    ui.set_width(ui.available_width());
                    ui.label(RichText::new(title).size(11.0).color(MAGENTA));
                    for (k, label, ty) in items.iter() {
                        ui.horizontal(|ui| {
                            match *ty {
                                "bool" => { let mut b = st[*k].as_bool().unwrap_or(*k != "think"); if ui.checkbox(&mut b, *label).changed() { st[*k] = json!(b); changed = Some((k.to_string(), json!(b))); } }
                                "num" => { let mut n = st[*k].as_f64().unwrap_or(0.0) as i64; ui.label(*label); if ui.add(egui::DragValue::new(&mut n).range(0..=8192)).changed() { st[*k] = json!(n); changed = Some((k.to_string(), json!(n))); } }
                                _ => { let mut f = st[*k].as_f64().unwrap_or(0.6); ui.label(*label); if ui.add(egui::DragValue::new(&mut f).speed(0.01).range(0.0..=2.0)).changed() { st[*k] = json!(f); changed = Some((k.to_string(), json!(f))); } }
                            }
                        });
                    }
                });
                ui.add_space(6.0);
            }
            self.s.lock().unwrap().settings = st;
            if let Some((k, v)) = changed {
                self.bg(ctx, move |api, s| { match api.post("/api/mind", &json!({ "settings": { k.clone(): v } })) { Ok(r) => { s.lock().unwrap().settings = r["settings"].clone(); } Err(e) => App::toast(s, e, true) } });
            }
        });
    }
}

fn main() -> eframe::Result<()> {
    #[cfg(windows)] if std::env::var("DUET_SHELL_NOLOCK").is_err() { unsafe {
        win::SetLastError(0);
        win::CreateMutexW(std::ptr::null(), 0, win::w("Local\\DuetMatrixGridShell").as_ptr());
        if win::GetLastError() == 183 { return Ok(()); }
    } }
    // Linux: a lock file, held until this process ends
    #[cfg(not(windows))]
    let _lock = {
        let dir = std::env::var("XDG_RUNTIME_DIR").map(PathBuf::from).unwrap_or_else(|_| std::env::temp_dir());
        let f = std::fs::File::create(dir.join("duet-matrix-native.lock")).ok();
        if std::env::var("DUET_SHELL_NOLOCK").is_err() { if let Some(Err(std::fs::TryLockError::WouldBlock)) = f.as_ref().map(|f| f.try_lock()) { return Ok(()); } }
        f
    };
    let port: u16 = std::env::var("PORT").ok().and_then(|p| p.parse().ok()).unwrap_or(4173);
    // attach to a running server, else start ours
    let server = if up(port) { None } else {
        let free = TcpListener::bind(("127.0.0.1", port)).is_ok();
        let c = if free { start_server(port) } else { None };
        let t = Instant::now();
        while !up(port) && t.elapsed() < Duration::from_secs(30) { std::thread::sleep(Duration::from_millis(150)); }
        c
    };
    let opts = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default().with_title("Duet Matrix Grid").with_inner_size([1360.0, 880.0]).with_min_inner_size([960.0, 620.0]),
        vsync: true,
        ..Default::default()
    };
    eframe::run_native("Duet Matrix Grid", opts, Box::new(move |cc| Ok(Box::new(App::new(cc, port, server)))))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn linux_data_folder_follows_xdg() {
        let s = |v: &str| Some(v.to_string());
        assert_eq!(xdg_data(s("/data"), s("/home/u")), Path::new("/data/duet-matrix"));
        assert_eq!(xdg_data(None, s("/home/u")), Path::new("/home/u/.local/share/duet-matrix"));
        assert_eq!(xdg_data(s("relative"), s("/home/u")), Path::new("/home/u/.local/share/duet-matrix"));   // the XDG spec: ignore it
    }
}
