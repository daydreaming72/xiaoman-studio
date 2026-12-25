"""Local-only platform credentials, protected with Windows current-user DPAPI."""
import ctypes
from ctypes import wintypes
import json
import os
from pathlib import Path
import re
import threading
import urllib.error
import urllib.parse
import urllib.request
import folder_paths

STATE=Path(folder_paths.get_user_directory())/'default/xiaoman_studio'
FILE=STATE/'platform-auth.dpapi'
LOCK=threading.RLock()
HOSTS={'civitai':'civitai.com','huggingface':'huggingface.co'}

class Blob(ctypes.Structure):
    _fields_=[('cbData',wintypes.DWORD),('pbData',ctypes.POINTER(ctypes.c_ubyte))]

def crypt(raw,decrypt=False):
    if os.name!='nt':raise ValueError('此授权保存功能需要 Windows 用户加密支持。')
    source_buffer=(ctypes.c_ubyte*len(raw)).from_buffer_copy(raw)
    source=Blob(len(raw),source_buffer);result=Blob()
    api=ctypes.WinDLL('crypt32',use_last_error=True)
    api.CryptProtectData.argtypes=[ctypes.POINTER(Blob),wintypes.LPCWSTR,ctypes.c_void_p,ctypes.c_void_p,ctypes.c_void_p,wintypes.DWORD,ctypes.POINTER(Blob)]
    api.CryptProtectData.restype=wintypes.BOOL
    api.CryptUnprotectData.argtypes=[ctypes.POINTER(Blob),ctypes.c_void_p,ctypes.c_void_p,ctypes.c_void_p,ctypes.c_void_p,wintypes.DWORD,ctypes.POINTER(Blob)]
    api.CryptUnprotectData.restype=wintypes.BOOL
    kernel=ctypes.WinDLL('kernel32',use_last_error=True)
    kernel.LocalFree.argtypes=[ctypes.c_void_p];kernel.LocalFree.restype=ctypes.c_void_p
    if decrypt:ok=api.CryptUnprotectData(ctypes.byref(source),None,None,None,None,1,ctypes.byref(result))
    else:ok=api.CryptProtectData(ctypes.byref(source),'Xiaoman platform credentials',None,None,None,1,ctypes.byref(result))
    if not ok:raise ValueError('Windows 用户加密失败，请使用原 Windows 账号重新设置令牌。')
    try:return ctypes.string_at(result.pbData,result.cbData)
    finally:kernel.LocalFree(result.pbData)

def read():
    with LOCK:
        if not FILE.exists():return {}
        try:return json.loads(crypt(FILE.read_bytes(),True))
        except (ValueError,OSError,json.JSONDecodeError):raise ValueError('无法读取本机授权，请清除后重新填写。') from None

def token(platform):
    if platform not in HOSTS:raise ValueError('不支持的平台。')
    return read().get(platform,'')
def status():
    try:data=read();error=''
    except ValueError as e:data={};error=str(e)
    return {'platforms':{name:{'configured':bool(data.get(name))} for name in HOSTS},'storage':'Windows 当前用户加密','error':error}

def save(platform,value='',clear=False):
    if platform not in HOSTS:raise ValueError('不支持的平台。')
    if not isinstance(value,str):raise ValueError('请输入有效令牌。')
    value=value.strip()
    if not clear and (not value or len(value)>4096 or not re.fullmatch(r'[A-Za-z0-9_.\-]+',value)):raise ValueError('令牌格式无效；只粘贴令牌本身，不含 Bearer 或空格。')
    with LOCK:
        try:data=read()
        except ValueError:
            if not clear:raise
            data={}
        if clear:data.pop(platform,None)
        else:data[platform]=value
        STATE.mkdir(parents=True,exist_ok=True)
        if data:
            temporary=FILE.with_suffix('.tmp');temporary.write_bytes(crypt(json.dumps(data).encode()));os.replace(temporary,FILE)
        elif FILE.exists():FILE.unlink()
    return status()

def platform_for(url):
    parsed=urllib.parse.urlsplit(url)
    if parsed.scheme!='https' or parsed.port not in {None,443} or parsed.username:return None
    return next((name for name,host in HOSTS.items() if parsed.hostname==host),None)

def headers(url,scope=None):
    platform=platform_for(url)
    if not platform or (scope is not None and platform!=scope):return {}
    value=token(platform)
    return {'Authorization':'Bearer '+value} if value else {}

class AuthRedirect(urllib.request.HTTPRedirectHandler):
    def __init__(self,scope):super().__init__();self.scope=scope
    def redirect_request(self,req,fp,code,msg,response_headers,newurl):
        if urllib.parse.urlsplit(newurl).scheme!='https':raise ValueError('平台跳转不是 HTTPS，已停止。')
        redirected=super().redirect_request(req,fp,code,msg,response_headers,newurl)
        if redirected:
            redirected.remove_header('Authorization')
            if self.scope is not None:
                for key,value in headers(newurl,self.scope).items():redirected.add_header(key,value)
        return redirected

def open_url(url,extra=None,timeout=20):
    scope=platform_for(url)
    request=urllib.request.Request(url,headers={**(extra or {}),**headers(url)})
    return urllib.request.build_opener(AuthRedirect(scope)).open(request,timeout=timeout)

def redact(message):
    try:
        for value in read().values():
            if value:message=message.replace(value,'[已隐藏]')
    except ValueError:pass
    return message

def http_message(code,platform=None):
    if code==401:return '令牌未填写、无效或已过期。请在“平台授权”中保存并测试令牌。'
    if code==403:return '平台拒绝访问：可能缺少模型权限、尚未同意条款，或触发平台访问保护。请打开模型页核对；令牌不能替代模型授权。'
    if code==429:return '平台请求过于频繁，请稍后重试。'
    return '平台请求未完成（HTTP '+str(code)+'），请稍后重试。'

def test(platform):
    if not token(platform):return {'ok':False,'message':'尚未设置令牌，请先保存。'}
    url={'civitai':'https://civitai.com/api/v1/me','huggingface':'https://huggingface.co/api/whoami-v2'}[platform]
    try:
        with open_url(url,{'User-Agent':'XiaomanStudio/1.0','Accept':'application/json'}) as response:
            data=json.loads(response.read(1024*1024))
            if not isinstance(data,dict) or not any(data.get(key) for key in ['id','username','name','userId','user']):return {'ok':False,'message':'平台未返回可确认的账号信息，请打开官网核对令牌。'}
        return {'ok':True,'message':'授权连接成功。仅能下载该账号已有权限访问的模型。'}
    except urllib.error.HTTPError as e:return {'ok':False,'message':http_message(e.code,platform)}
    except (OSError,ValueError):return {'ok':False,'message':'连接测试未完成，请检查网络或稍后重试。'}
