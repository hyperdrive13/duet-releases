// Duet sandbox runner: starts one command with a restricted token (administrators removed, all privileges but
// change-notify dropped, Low integrity) inside a job object (kill on close, memory and process-count limits, no
// UI access), passes its own stdin/stdout/stderr through, and exits with the child's exit code.
// Low integrity means the child cannot write to anything at Medium or above (the user's files, Duet's data, the
// registry under HKCU except the low key) and cannot read files labelled no-read-up.
// Usage: sandbox-run.exe [--appcontainer] <workdir> <timeoutSec (0 = none)> <memoryMiB (0 = none)> <command line...>
// --appcontainer (no network): instead of the restricted token, the child runs in the AppContainer "Duet.Sandbox"
// created with NO capabilities (no internetClient, no privateNetworkClientServer), so Windows refuses every socket
// it opens: outbound TCP/UDP, DNS and loopback. Creating the profile needs no administrator rights. The container
// SID gets read/write on the work folder only; system folders and Program Files are readable by every AppContainer.
// Runtimes installed in the user's profile (Duet itself under %LOCALAPPDATA%\Programs, a per-user Python) are not,
// so the folder of the program being started gets read/execute for the container SID when it lies under the profile.
// The program is resolved the way CreateProcess resolves it (as given, the work folder, then PATH).
// Limits (stated): "cmd /c dir" cannot list the work folder and PowerShell's $PWD shows C:\ (both can still read and
// write files there by name); a runtime started only indirectly (e.g. python launched from a .cmd shim) is not granted.
// If the container cannot be created the runner exits 126 and runs nothing (never silently with the network on).
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using System.Security.AccessControl;
using System.Security.Principal;

static class SandboxRun {
  const uint TOKEN_ALL = 0xF01FF;
  const uint DISABLE_MAX_PRIVILEGE = 0x1, LUA_TOKEN = 0x4;
  const int TokenIntegrityLevel = 25;
  const uint SE_GROUP_INTEGRITY = 0x20;
  const uint CREATE_SUSPENDED = 0x4, CREATE_NO_WINDOW = 0x08000000, CREATE_UNICODE_ENVIRONMENT = 0x400, CREATE_BREAKAWAY_FROM_JOB = 0x01000000;
  const int STARTF_USESTDHANDLES = 0x100;
  const uint WAIT_TIMEOUT = 0x102, INFINITE = 0xFFFFFFFF;

  [StructLayout(LayoutKind.Sequential)] struct SID_AND_ATTRIBUTES { public IntPtr Sid; public uint Attributes; }
  [StructLayout(LayoutKind.Sequential)] struct TOKEN_MANDATORY_LABEL { public SID_AND_ATTRIBUTES Label; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct STARTUPINFO {
    public int cb; public string lpReserved, lpDesktop, lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
    public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
  [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [StructLayout(LayoutKind.Sequential)] struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
    public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize;
    public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS { public ulong a, b, c, d, e, f; }
  [StructLayout(LayoutKind.Sequential)] struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
    public JOBOBJECT_BASIC_LIMIT_INFORMATION Basic; public IO_COUNTERS Io; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
  [StructLayout(LayoutKind.Sequential)] struct JOBOBJECT_BASIC_UI_RESTRICTIONS { public uint UIRestrictionsClass; }

  [StructLayout(LayoutKind.Sequential)] struct SECURITY_CAPABILITIES { public IntPtr AppContainerSid; public IntPtr Capabilities; public uint CapabilityCount; public uint Reserved; }
  [StructLayout(LayoutKind.Sequential)] struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }
  const uint EXTENDED_STARTUPINFO_PRESENT = 0x00080000;
  static readonly IntPtr PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES = new IntPtr(0x00020009);
  [DllImport("userenv", CharSet = CharSet.Unicode)] static extern int CreateAppContainerProfile(string name, string display, string desc, IntPtr caps, uint count, out IntPtr sid);
  [DllImport("userenv", CharSet = CharSet.Unicode)] static extern int DeriveAppContainerSidFromAppContainerName(string name, out IntPtr sid);
  [DllImport("kernel32", SetLastError = true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32", SetLastError = true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attr, IntPtr value, IntPtr size, IntPtr prev, IntPtr ret);
  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcess(string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, string env, string dir, ref STARTUPINFOEX si, out PROCESS_INFORMATION pi);
  [DllImport("advapi32", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertSidToStringSid(IntPtr sid, out string s);

  const string CONTAINER = "Duet.Sandbox";
  static void NoContainer(string why) { Console.Error.WriteLine("sandbox: no-network container unavailable (" + why + "); nothing was run"); Environment.Exit(126); }
  static IntPtr ContainerSid() {
    IntPtr sid;
    int hr = CreateAppContainerProfile(CONTAINER, "Duet sandbox (no network)", "Duet sandboxed runs without network access", IntPtr.Zero, 0, out sid);
    if (hr == unchecked((int)0x800700B7)) hr = DeriveAppContainerSidFromAppContainerName(CONTAINER, out sid); // already exists
    if (hr != 0 || sid == IntPtr.Zero) NoContainer("CreateAppContainerProfile 0x" + hr.ToString("X8"));
    return sid;
  }
  static void Grant(string dir, string sid) {
    var who = new SecurityIdentifier(sid);
    var di = new System.IO.DirectoryInfo(dir);
    var acl = di.GetAccessControl(AccessControlSections.Access);
    acl.AddAccessRule(new FileSystemAccessRule(who, FileSystemRights.Modify | FileSystemRights.Synchronize, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
    di.SetAccessControl(acl);
    foreach (var f in di.GetFiles("*", System.IO.SearchOption.AllDirectories)) {
      var fa = f.GetAccessControl(AccessControlSections.Access);
      fa.AddAccessRule(new FileSystemAccessRule(who, FileSystemRights.Modify | FileSystemRights.Synchronize, AccessControlType.Allow));
      f.SetAccessControl(fa);
    }
  }

  // Read/execute for the container on a runtime folder (and everything in it), unless it already has it.
  static void GrantRuntime(string folder, string sid) {
    var who = new SecurityIdentifier(sid);
    var rx = FileSystemRights.ReadAndExecute | FileSystemRights.Synchronize;
    var di = new System.IO.DirectoryInfo(folder);
    if (!di.Exists) return;
    var acl = di.GetAccessControl(AccessControlSections.Access);
    foreach (FileSystemAccessRule r in acl.GetAccessRules(true, false, typeof(SecurityIdentifier)))
      if (who.Equals(r.IdentityReference) && r.AccessControlType == AccessControlType.Allow && (r.FileSystemRights & FileSystemRights.ReadAndExecute) == FileSystemRights.ReadAndExecute) return;
    acl.AddAccessRule(new FileSystemAccessRule(who, rx, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
    di.SetAccessControl(acl);
    foreach (var d in di.GetDirectories("*", System.IO.SearchOption.AllDirectories)) {
      try { var a = d.GetAccessControl(AccessControlSections.Access); a.AddAccessRule(new FileSystemAccessRule(who, rx, InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow)); d.SetAccessControl(a); } catch (Exception) { /* link or locked */ }
    }
    foreach (var f in di.GetFiles("*", System.IO.SearchOption.AllDirectories)) {
      try { var fa = f.GetAccessControl(AccessControlSections.Access); fa.AddAccessRule(new FileSystemAccessRule(who, rx, AccessControlType.Allow)); f.SetAccessControl(fa); } catch (Exception) { /* link or locked */ }
    }
  }

  static string ProgramOf(string cmd) {
    cmd = cmd.Trim();
    if (cmd.StartsWith("\"")) { int e = cmd.IndexOf('"', 1); return e > 0 ? cmd.Substring(1, e - 1) : cmd.Substring(1); }
    int sp = cmd.IndexOf(' '); return sp > 0 ? cmd.Substring(0, sp) : cmd;
  }

  static string FindProgram(string cmd, string dir) {
    string prog = Environment.ExpandEnvironmentVariables(ProgramOf(cmd));
    var exts = new System.Collections.Generic.List<string> { "" };
    if (System.IO.Path.GetExtension(prog) == "") exts.AddRange(new[] { ".exe", ".com", ".bat", ".cmd" });
    var places = new System.Collections.Generic.List<string>();
    if (System.IO.Path.IsPathRooted(prog)) places.Add("");
    else {
      places.Add(dir);
      foreach (var d in (Environment.GetEnvironmentVariable("PATH") ?? "").Split(';')) if (d.Trim().Length > 0) places.Add(d.Trim().Trim('"'));
    }
    foreach (var place in places) foreach (var ext in exts) {
      try { string c = place == "" ? prog + ext : System.IO.Path.Combine(place, prog + ext); if (System.IO.File.Exists(c)) return System.IO.Path.GetFullPath(c); } catch (Exception) { }
    }
    return null;
  }

  // Grants the runtime folder only when it is under the user's profile; elsewhere a grant is not needed.
  static void GrantProgramFolder(string cmd, string dir, string sid) {
    try {
      string exe = FindProgram(cmd, dir);
      if (exe == null) return;
      string folder = System.IO.Path.GetDirectoryName(exe);
      string profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
      if (string.IsNullOrEmpty(folder) || string.IsNullOrEmpty(profile)) return;
      string f = folder.TrimEnd('\\') + "\\", u = profile.TrimEnd('\\') + "\\";
      if (!f.StartsWith(u, StringComparison.OrdinalIgnoreCase)) return;
      if (System.IO.Path.GetFullPath(dir).TrimEnd('\\').StartsWith(folder.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase)) return; // the work folder itself
      GrantRuntime(folder, sid);
    } catch (Exception) { /* the program then fails to start inside the container, visibly */ }
  }

  [DllImport("advapi32", SetLastError = true)] static extern bool OpenProcessToken(IntPtr p, uint access, out IntPtr tok);
  [DllImport("advapi32", SetLastError = true)] static extern bool CreateRestrictedToken(IntPtr tok, uint flags, uint nDis, IntPtr dis, uint nPriv, IntPtr priv, uint nRes, IntPtr res, out IntPtr newTok);
  [DllImport("advapi32", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertStringSidToSid(string s, out IntPtr sid);
  [DllImport("advapi32", SetLastError = true)] static extern bool SetTokenInformation(IntPtr tok, int cls, ref TOKEN_MANDATORY_LABEL info, int len);
  [DllImport("advapi32", SetLastError = true)] static extern int GetLengthSid(IntPtr sid);
  [DllImport("advapi32", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessAsUser(IntPtr tok, string app, StringBuilder cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, string env, string dir, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  [DllImport("kernel32", SetLastError = true)] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32", SetLastError = true)] static extern IntPtr GetStdHandle(int n);
  [DllImport("kernel32", SetLastError = true)] static extern bool DuplicateHandle(IntPtr sp, IntPtr h, IntPtr tp, out IntPtr th, uint access, bool inherit, uint opts);
  [DllImport("kernel32", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr a, string name);
  [DllImport("kernel32", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int cls, ref JOBOBJECT_EXTENDED_LIMIT_INFORMATION info, int len);
  [DllImport("kernel32", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int cls, ref JOBOBJECT_BASIC_UI_RESTRICTIONS info, int len);
  [DllImport("kernel32", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr p);
  [DllImport("kernel32", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint code);
  [DllImport("kernel32", SetLastError = true)] static extern uint ResumeThread(IntPtr t);
  [DllImport("kernel32", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr p, out uint code);

  static IntPtr Inheritable(int std) {
    IntPtr h = GetStdHandle(std), d;
    if (h == IntPtr.Zero || h == new IntPtr(-1)) return IntPtr.Zero;
    return DuplicateHandle(GetCurrentProcess(), h, GetCurrentProcess(), out d, 0, true, 2) ? d : IntPtr.Zero;
  }
  static void Fail(string what) { Console.Error.WriteLine("sandbox: " + what + ": " + new Win32Exception(Marshal.GetLastWin32Error()).Message); Environment.Exit(125); }

  [DllImport("advapi32", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string sddl, uint rev, out IntPtr sd, out uint len);
  [DllImport("advapi32", SetLastError = true)] static extern bool GetSecurityDescriptorSacl(IntPtr sd, out bool present, out IntPtr sacl, out bool defaulted);
  [DllImport("advapi32", SetLastError = true, CharSet = CharSet.Unicode)] static extern uint SetNamedSecurityInfo(string name, int type, uint info, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);

  // --protect <path>: Medium label with no-read-up and no-write-up (inherited by everything inside a folder), so a
  // Low process can neither read nor change it. --unprotect <path>: back to the default (no explicit label).
  // --low <folder>: Low label, so sandboxed code may write there.
  static int Label(string mode, string path) {
    bool dir = System.IO.Directory.Exists(path);
    string sddl = mode == "--protect" ? (dir ? "S:(ML;OICI;NRNW;;;ME)" : "S:(ML;;NRNW;;;ME)")
      : mode == "--low" ? "S:(ML;OICI;NW;;;LW)" : "S:";
    IntPtr sd, sacl; uint len; bool present, def;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptor(sddl, 1, out sd, out len)) Fail("sddl");
    if (!GetSecurityDescriptorSacl(sd, out present, out sacl, out def)) Fail("sacl");
    uint r = SetNamedSecurityInfo(path, 1 /* SE_FILE_OBJECT */, 0x10 /* LABEL_SECURITY_INFORMATION */, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero, sacl);
    if (r != 0) { Console.Error.WriteLine("sandbox: label " + path + ": " + new Win32Exception((int)r).Message); return 1; }
    return 0;
  }

  static int Main(string[] args) {
    if (args.Length == 2 && (args[0] == "--protect" || args[0] == "--unprotect" || args[0] == "--low")) return Label(args[0], args[1]);
    bool container = args.Length > 0 && args[0] == "--appcontainer";
    if (container) { var rest = new string[args.Length - 1]; Array.Copy(args, 1, rest, 0, rest.Length); args = rest; }
    if (args.Length < 4) { Console.Error.WriteLine("usage: sandbox-run [--appcontainer] <workdir> <timeoutSec> <memoryMiB> <command line>"); return 125; }
    string dir = args[0]; uint timeoutSec = uint.Parse(args[1]); ulong memMiB = ulong.Parse(args[2]);
    string cmd = string.Join(" ", args, 3, args.Length - 3);

    IntPtr tok, rtok, lowSid;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_ALL, out tok)) Fail("OpenProcessToken");
    if (!CreateRestrictedToken(tok, DISABLE_MAX_PRIVILEGE | LUA_TOKEN, 0, IntPtr.Zero, 0, IntPtr.Zero, 0, IntPtr.Zero, out rtok)) Fail("CreateRestrictedToken");
    if (!ConvertStringSidToSid("S-1-16-4096", out lowSid)) Fail("low SID");
    var tml = new TOKEN_MANDATORY_LABEL(); tml.Label.Sid = lowSid; tml.Label.Attributes = SE_GROUP_INTEGRITY;
    if (!SetTokenInformation(rtok, TokenIntegrityLevel, ref tml, Marshal.SizeOf(tml) + GetLengthSid(lowSid))) Fail("set Low integrity");

    IntPtr job = CreateJobObject(IntPtr.Zero, null);
    var lim = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
    lim.Basic.LimitFlags = 0x2000 /* KILL_ON_JOB_CLOSE */ | 0x8 /* ACTIVE_PROCESS */ | 0x400 /* DIE_ON_UNHANDLED_EXCEPTION */;
    lim.Basic.ActiveProcessLimit = 32;
    if (memMiB > 0) { lim.Basic.LimitFlags |= 0x200 /* JOB_MEMORY */; lim.JobMemoryLimit = new UIntPtr(memMiB * 1024 * 1024); }
    if (!SetInformationJobObject(job, 9, ref lim, Marshal.SizeOf(lim))) Fail("job limits");
    var ui = new JOBOBJECT_BASIC_UI_RESTRICTIONS(); ui.UIRestrictionsClass = 0xFF; // no desktop, clipboard, global atoms, display or system settings changes
    SetInformationJobObject(job, 4, ref ui, Marshal.SizeOf(ui));

    var si = new STARTUPINFO(); si.cb = Marshal.SizeOf(si); si.dwFlags = STARTF_USESTDHANDLES;
    si.hStdInput = Inheritable(-10); si.hStdOutput = Inheritable(-11); si.hStdError = Inheritable(-12);
    // A minimal environment: nothing secret from Duet's environment is passed on.
    var env = new StringBuilder();
    foreach (var k in new[] { "SystemRoot", "SystemDrive", "windir", "ComSpec", "PATH", "PATHEXT", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "OS", "USERNAME", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "ProgramFiles", "ProgramData", "PSModulePath" }) {
      var v = Environment.GetEnvironmentVariable(k); if (v != null) env.Append(k).Append('=').Append(v).Append('\0');
    }
    foreach (System.Collections.DictionaryEntry e in Environment.GetEnvironmentVariables()) {
      var k = (string)e.Key; if (k.StartsWith("DUET_SANDBOX_")) env.Append(k.Substring(13)).Append('=').Append((string)e.Value).Append('\0');
    }
    env.Append("TEMP=").Append(dir).Append('\0').Append("TMP=").Append(dir).Append('\0').Append('\0');

    PROCESS_INFORMATION pi;
    if (container) {
      IntPtr sid = ContainerSid();
      string sidStr; if (!ConvertSidToStringSid(sid, out sidStr)) NoContainer("SID");
      try { Grant(dir, sidStr); } catch (Exception e) { NoContainer("granting the work folder: " + e.Message); }
      GrantProgramFolder(cmd, dir, sidStr);
      var caps = new SECURITY_CAPABILITIES(); caps.AppContainerSid = sid; caps.CapabilityCount = 0; caps.Capabilities = IntPtr.Zero; // no capabilities: no network
      IntPtr capsPtr = Marshal.AllocHGlobal(Marshal.SizeOf(caps)); Marshal.StructureToPtr(caps, capsPtr, false);
      IntPtr size = IntPtr.Zero; InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
      IntPtr list = Marshal.AllocHGlobal(size);
      if (!InitializeProcThreadAttributeList(list, 1, 0, ref size)) NoContainer("attribute list");
      if (!UpdateProcThreadAttribute(list, 0, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, capsPtr, new IntPtr(Marshal.SizeOf(caps)), IntPtr.Zero, IntPtr.Zero)) NoContainer("security capabilities attribute");
      var six = new STARTUPINFOEX(); six.StartupInfo = si; six.StartupInfo.cb = Marshal.SizeOf(six); six.lpAttributeList = list;
      if (!CreateProcess(null, new StringBuilder(cmd), IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT, env.ToString(), dir, ref six, out pi)) NoContainer("CreateProcess in the container: " + new Win32Exception(Marshal.GetLastWin32Error()).Message);
    } else if (!CreateProcessAsUser(rtok, null, new StringBuilder(cmd), IntPtr.Zero, IntPtr.Zero, true, CREATE_SUSPENDED | CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT, env.ToString(), dir, ref si, out pi)) Fail("CreateProcessAsUser");
    if (!AssignProcessToJobObject(job, pi.hProcess)) { TerminateJobObject(job, 1); Fail("AssignProcessToJobObject"); }
    ResumeThread(pi.hThread);
    if (WaitForSingleObject(pi.hProcess, timeoutSec > 0 ? timeoutSec * 1000 : INFINITE) == WAIT_TIMEOUT) {
      TerminateJobObject(job, 124); Console.Error.WriteLine("sandbox: stopped after " + timeoutSec + "s"); return 124;
    }
    uint code; GetExitCodeProcess(pi.hProcess, out code);
    TerminateJobObject(job, 0); // anything it left running
    return (int)code;
  }
}
