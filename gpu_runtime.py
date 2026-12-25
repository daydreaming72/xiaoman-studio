import asyncio
import json
import time
import urllib.error
import urllib.request

from aiohttp import web
import comfy.model_management as model_management
from server import PromptServer

from .prompt_model import MODEL, BASE

GPU_LOCK = asyncio.Lock()
OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def ollama(path, data=None):
    request = urllib.request.Request(BASE + path, None if data is None else json.dumps(data).encode(), {'Content-Type': 'application/json'})
    with OPENER.open(request, timeout=60) as response:
        return json.load(response)


def unload_text_model():
    try:
        loaded = ollama('/api/ps')['models']
        if not any(item['name'] == MODEL for item in loaded):
            return
        ollama('/api/generate', {'model': MODEL, 'keep_alive': 0})
        for _ in range(100):
            if not any(item['name'] == MODEL for item in ollama('/api/ps')['models']):
                return
            time.sleep(.1)
        raise RuntimeError('文字模型尚未释放显存，请稍候重试。')
    except urllib.error.URLError as error:
        # Drawing is available even when Ollama is not running.
        if isinstance(error.reason, ConnectionRefusedError) or getattr(error.reason, 'winerror', None) == 10061:
            return
        raise RuntimeError('无法确认文字模型已释放显存：' + str(error)) from error


def release_drawing_models():
    model_management.unload_all_models()
    model_management.soft_empty_cache(True)


async def prepare_text():
    if PromptServer.instance.prompt_queue.get_tasks_remaining():
        raise ValueError('绘图任务尚未结束，请等队列空闲后再整理文字。')
    await asyncio.to_thread(release_drawing_models)


@web.middleware
async def drawing_gate(request, handler):
    if request.method == 'POST' and request.path in {'/prompt', '/api/prompt'}:
        async with GPU_LOCK:
            try:
                await asyncio.to_thread(unload_text_model)
            except (ValueError, OSError, RuntimeError) as error:
                return web.json_response({'error': str(error)}, status=503)
            return await handler(request)
    return await handler(request)
