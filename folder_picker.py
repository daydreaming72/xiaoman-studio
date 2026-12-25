import json
import sys
import tkinter
from tkinter import filedialog

root = tkinter.Tk()
root.withdraw()
root.attributes('-topmost', True)
path = filedialog.askdirectory(parent=root, title='选择生成图片的保存文件夹', mustexist=False)
root.destroy()
sys.stdout.reconfigure(encoding='utf-8')
print(json.dumps({'path': path}, ensure_ascii=False))
