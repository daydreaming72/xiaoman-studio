import ctypes
import json
import msvcrt
import os
import socket
import subprocess
import sys
import time
import traceback
import urllib.request
import webbrowser
from pathlib import Path
try:
    import tkinter
    from tkinter import ttk
except ImportError:  # The portable ComfyUI Python has no tkinter; start without the splash window.
    tkinter = None

ROOT = Path(__file__).resolve().parents[2]
LOG = ROOT / 'studio-startup.log'
# Run ComfyUI with the same Python environment that runs this launcher.
PYTHON = Path(sys.executable).with_name('python.exe')
STATE = ROOT / 'user/default/xiaoman_studio'
URL = 'http://127.0.0.1:8188/studio?version=15'
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def ready():
    try:
        with OPENER.open('http://127.0.0.1:8188/studio/health', timeout=1) as response:
            return json.load(response).get('version', 0) >= 4
    except (OSError, ValueError):
        return False


def launch_browser():
    folders = [os.environ.get(name) for name in ('ProgramFiles(x86)', 'ProgramFiles')]
    edge = next((path for folder in folders if folder and (path := Path(folder) / 'Microsoft/Edge/Application/msedge.exe').is_file()), None)
    if edge:
        startup = subprocess.STARTUPINFO()
        startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        startup.wShowWindow = 1
        subprocess.Popen([str(edge), '--app=' + URL, '--window-size=1440,960'], startupinfo=startup, stdin=subprocess.DEVNULL)
    else:
        webbrowser.open(URL)


def rotate_log():
    try:
        if LOG.stat().st_size > 5 * 1024 * 1024:
            LOG.replace(LOG.with_suffix('.old.log'))
    except OSError:
        pass  # Missing, or still held open by a running ComfyUI.


def main():
    STATE.mkdir(parents=True, exist_ok=True)
    lock_path = STATE / 'launcher.lock'
    lock_path.touch(exist_ok=True)
    with lock_path.open('r+b') as lock:
        if lock_path.stat().st_size == 0:
            lock.write(b'1')
            lock.flush()
        lock.seek(0)
        try:
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError:
            return
        splash = None
        try:
            if tkinter and not ready():
                splash = tkinter.Tk()
                splash.title('小满创作工作台')
                splash.geometry('440x155')
                splash.resizable(False, False)
                splash.attributes('-topmost', True)
                splash.protocol('WM_DELETE_WINDOW', splash.withdraw)
                ttk.Label(splash, text='正在启动 ComfyUI…', font=('Microsoft YaHei UI', 14)).pack(pady=(22, 10))
                ttk.Label(splash, text='首次载入需要等候；准备好后会自动打开工作台。').pack()
                progress = ttk.Progressbar(splash, mode='indeterminate', length=360)
                progress.pack(pady=16)
                progress.start(15)
                splash.update()
            rotate_log()
            with LOG.open('a', encoding='utf-8') as log:
                log.write('\n[' + time.strftime('%Y-%m-%d %H:%M:%S') + '] desktop launcher started\n')
                log.flush()
                try:
                    OPENER.open('http://127.0.0.1:11434/api/version', timeout=1).close()
                except OSError:
                    ollama = Path(os.environ['LOCALAPPDATA']) / 'Programs/Ollama/ollama.exe'
                    if ollama.is_file():
                        subprocess.Popen([str(ollama), 'serve'], stdin=subprocess.DEVNULL, stdout=log, stderr=log, creationflags=subprocess.CREATE_NO_WINDOW)
                if not ready():
                    with socket.socket() as probe:
                        occupied = probe.connect_ex(('127.0.0.1', 8188)) == 0
                    process = None
                    if not occupied:
                        process = subprocess.Popen([str(PYTHON), '-u', str(ROOT / 'main.py'), '--listen', '127.0.0.1', '--port', '8188', '--preview-method', 'none'], cwd=ROOT, stdin=subprocess.DEVNULL, stdout=log, stderr=log, creationflags=subprocess.CREATE_NO_WINDOW)
                        log.write('ComfyUI process started: ' + str(process.pid) + '\n')
                        log.flush()
                    started = time.monotonic()
                    for _ in range(360):
                        if ready():
                            break
                        if process and process.poll() is not None:
                            raise RuntimeError('ComfyUI 启动后退出，退出码 ' + str(process.returncode))
                        if occupied and time.monotonic() - started > 30:
                            raise RuntimeError('端口 8188 被其他程序占用，或已有的 ComfyUI 没有响应。')
                        if splash:
                            splash.update()
                        time.sleep(.5)
                    else:
                        raise RuntimeError('ComfyUI 启动未完成。请查看 ' + str(LOG))
                log.write('Workbench ready; opening browser\n')
                log.flush()
            if splash:
                splash.destroy()
                splash = None
            launch_browser()
        except Exception as error:
            with LOG.open('a', encoding='utf-8') as log:
                traceback.print_exc(file=log)
            ctypes.windll.user32.MessageBoxW(0, '工作台启动失败：' + str(error) + '\n\n详细原因已记录在 ' + str(LOG), '小满创作工作台', 0)
        finally:
            if splash:
                splash.destroy()


if __name__ == '__main__':
    main()

