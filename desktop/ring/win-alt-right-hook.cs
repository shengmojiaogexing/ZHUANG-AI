using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

namespace AuroraRingHook
{
    internal static class Program
    {
        private const int WH_MOUSE_LL = 14;
        private const int WM_MOUSEMOVE = 0x0200;
        private const int WM_RBUTTONDOWN = 0x0204;
        private const int WM_RBUTTONUP = 0x0205;
        private const int VK_MENU = 0x12;

        // 轻点判定阈值：移动不超过 6px 且按住不超过 350ms 才触发圆环；
        // 拖拽超过 6px（如 Photoshop Alt+右键拖拽调节画笔大小/硬度）完全透传不干扰！
        private const int TAP_MAX_DIST_PX = 6;
        private const int TAP_MAX_DURATION_MS = 350;

        [StructLayout(LayoutKind.Sequential)]
        private struct POINT
        {
            public int x;
            public int y;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct MSLLHOOKSTRUCT
        {
            public POINT pt;
            public uint mouseData;
            public uint flags;
            public uint time;
            public IntPtr dwExtraInfo;
        }

        private delegate IntPtr LowLevelMouseProc(int nCode, IntPtr wParam, IntPtr lParam);
        private static LowLevelMouseProc _proc;
        private static IntPtr _hook = IntPtr.Zero;
        private static string _scope = "global";

        private static bool _tracking = false;
        private static bool _dragged = false;
        private static int _downX = 0;
        private static int _downY = 0;
        private static int _downTick = 0;

        // 缓存最近一次前台进程判定结果，避免低级钩子内高频创建 Process 句柄导致句柄泄漏或超时
        private static uint _cachedPid = 0;
        private static int _cachedTick = 0;
        private static bool _cachedAllowed = false;

        [STAThread]
        private static void Main(string[] args)
        {
            if (args != null && args.Length > 0 && !string.IsNullOrEmpty(args[0]))
                _scope = args[0].Trim().ToLowerInvariant();

            // 监听父进程 stdin 关闭，保证主程序退出时钩子进程立即自动退出不残留
            Thread watcher = new Thread(() =>
            {
                try
                {
                    while (Console.ReadLine() != null) { }
                }
                catch { }
                try { Application.Exit(); } catch { }
                Environment.Exit(0);
            });
            watcher.IsBackground = true;
            watcher.Start();

            _proc = HookCallback;
            IntPtr mod = GetModuleHandle(null);
            _hook = SetWindowsHookEx(WH_MOUSE_LL, _proc, mod, 0);
            if (_hook == IntPtr.Zero)
            {
                Console.WriteLine("ERR:" + Marshal.GetLastWin32Error());
                Console.Out.Flush();
                return;
            }
            Console.WriteLine("READY");
            Console.Out.Flush();

            Application.Run();

            if (_hook != IntPtr.Zero)
            {
                UnhookWindowsHookEx(_hook);
                _hook = IntPtr.Zero;
            }
        }

        private static bool IsAllowedForeground()
        {
            if (_scope == "global") return true;
            if (_scope == "off") return false;
            try
            {
                IntPtr hwnd = GetForegroundWindow();
                if (hwnd == IntPtr.Zero) return false;
                uint pid;
                GetWindowThreadProcessId(hwnd, out pid);
                if (pid == 0) return false;

                int now = Environment.TickCount;
                if (pid == _cachedPid && unchecked(now - _cachedTick) < 1500)
                {
                    return _cachedAllowed;
                }

                bool allowed = false;
                using (Process p = Process.GetProcessById((int)pid))
                {
                    string name = (p != null && p.ProcessName != null) ? p.ProcessName : "";
                    allowed = name.IndexOf("Photoshop", StringComparison.OrdinalIgnoreCase) >= 0
                        || name.IndexOf("Aurora", StringComparison.OrdinalIgnoreCase) >= 0
                        || name.IndexOf("ZHUANG-AI", StringComparison.OrdinalIgnoreCase) >= 0
                        || name.IndexOf("electron", StringComparison.OrdinalIgnoreCase) >= 0;
                }
                _cachedPid = pid;
                _cachedTick = now;
                _cachedAllowed = allowed;
                return allowed;
            }
            catch
            {
                return false;
            }
        }

        private static IntPtr HookCallback(int nCode, IntPtr wParam, IntPtr lParam)
        {
            try
            {
                if (nCode >= 0)
                {
                    int msg = wParam.ToInt32();
                    if (msg == WM_RBUTTONDOWN)
                    {
                        bool altDown = (GetAsyncKeyState(VK_MENU) & 0x8000) != 0;
                        if (altDown && IsAllowedForeground())
                        {
                            MSLLHOOKSTRUCT info = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
                            _tracking = true;
                            _dragged = false;
                            _downX = info.pt.x;
                            _downY = info.pt.y;
                            _downTick = Environment.TickCount;
                        }
                        else
                        {
                            _tracking = false;
                        }
                    }
                    else if (msg == WM_MOUSEMOVE && _tracking && !_dragged)
                    {
                        MSLLHOOKSTRUCT info = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
                        if (Math.Abs(info.pt.x - _downX) > TAP_MAX_DIST_PX
                            || Math.Abs(info.pt.y - _downY) > TAP_MAX_DIST_PX)
                        {
                            // 用户正在拖拽（如 PS 调节笔刷大小/硬度），立即放行不触发圆环
                            _dragged = true;
                        }
                    }
                    else if (msg == WM_RBUTTONUP && _tracking)
                    {
                        _tracking = false;
                        int elapsed = unchecked(Environment.TickCount - _downTick);
                        if (!_dragged && elapsed >= 0 && elapsed <= TAP_MAX_DURATION_MS)
                        {
                            MSLLHOOKSTRUCT info = (MSLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(MSLLHOOKSTRUCT));
                            if (Math.Abs(info.pt.x - _downX) <= TAP_MAX_DIST_PX
                                && Math.Abs(info.pt.y - _downY) <= TAP_MAX_DIST_PX)
                            {
                                // 轻点抬起后再派发 TRIGGER：底层窗口正常收齐 Down+Up 绝不卡按键，
                                // 且圆环显示在 ButtonUp 完成之后，绝不再触发 contextmenu 瞬间秒关！
                                Console.WriteLine("TRIGGER");
                                Console.Out.Flush();
                            }
                        }
                    }
                }
            }
            catch { }
            return CallNextHookEx(_hook, nCode, wParam, lParam);
        }

        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr SetWindowsHookEx(int idHook, LowLevelMouseProc lpfn, IntPtr hMod, uint dwThreadId);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern bool UnhookWindowsHookEx(IntPtr hhk);

        [DllImport("user32.dll", SetLastError = true)]
        private static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr wParam, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern short GetAsyncKeyState(int vKey);

        [DllImport("user32.dll")]
        private static extern IntPtr GetForegroundWindow();

        [DllImport("user32.dll")]
        private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

        [DllImport("kernel32.dll", CharSet = CharSet.Auto)]
        private static extern IntPtr GetModuleHandle(string lpModuleName);
    }
}
