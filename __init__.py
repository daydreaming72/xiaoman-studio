import asyncio
import json
import logging
import os
import subprocess
import sys
from pathlib import Path

from aiohttp import web
import folder_paths
from server import PromptServer
import nodes
from . import prompt_model, storage, translation, lora_search, prompt_groups, lora_library, platform_auth, prompt_presets, prompt_rules
from .save_node import comfy_entrypoint
from .gpu_runtime import GPU_LOCK, prepare_text, drawing_gate

ROOT = Path(__file__).parent
WORKFLOWS = Path(folder_paths.get_user_directory()) / 'default' / 'workflows'
routes = PromptServer.instance.routes
compose_lock = asyncio.Lock()
PromptServer.instance.app.middlewares.append(drawing_gate)
PromptServer.instance.add_on_prompt_handler(lora_library.normalize_prompt_loras)


@routes.get('/studio/health')
async def health(request):
    return web.json_response({'version': 15, 'pid': os.getpid(), 'translation': translation.cache_stats()}, headers={'Cache-Control': 'no-store'})


@routes.get('/studio')
async def studio(request):
    return web.FileResponse(ROOT / 'studio.html', headers={'Cache-Control': 'no-store'})


@routes.get('/studio/prompt-group-rules')
async def prompt_group_rules(request):
    return web.json_response({'outfit':prompt_groups.OUTFIT,'character':prompt_groups.CHARACTER,'accessory':prompt_groups.ACCESSORY})


@routes.get('/studio/app.js')
async def app_script(request):
    return web.FileResponse(ROOT / 'app.js')


@routes.get('/studio/style.css')
async def app_style(request):
    return web.FileResponse(ROOT / 'style.css')


@routes.get('/studio/workflows')
async def workflows(request):
    return web.json_response(await asyncio.to_thread(read_workflows))


def read_workflows():
    """One damaged file must not keep the whole workbench from opening."""
    result = []
    for path in sorted(WORKFLOWS.rglob('*.json')):
        name = path.relative_to(WORKFLOWS).as_posix()
        try:
            workflow = json.loads(path.read_text(encoding='utf-8-sig'))
            if not isinstance(workflow, dict) or not isinstance(workflow.get('nodes'), list):
                raise ValueError('not a node workflow')
        except (OSError, ValueError) as error:
            logging.warning('Studio skipped workflow %s: %s', name, error)
            continue
        result.append({'name': name, 'workflow': workflow})
    return result


@routes.get('/studio/lora-search')
async def search_loras(request):
    try:
        query = request.query
        result = await asyncio.to_thread(lora_search.search, query.get('q', ''), query.get('source', 'civitai'), query.get('base', ''), query.get('sort', 'downloads'), query.get('cursor', ''))
        return web.json_response(result, headers={'Cache-Control': 'no-store'})
    except (ValueError, TypeError, KeyError) as error:
        return web.json_response({'error': str(error)}, status=400)


@routes.get('/studio/recent')
async def recent(request):
    return web.json_response(await asyncio.to_thread(storage.recent_images))


@routes.post('/studio/images-existing')
async def images_existing(request):
    data = await request.json()
    return web.json_response(await asyncio.to_thread(storage.existing_images, data.get('images', [])))


@routes.get('/studio/thumb')
async def thumb(request):
    try:
        path = await asyncio.to_thread(storage.thumbnail, dict(request.query))
    except (ValueError, OSError) as error:
        raise web.HTTPNotFound(text=str(error))
    return web.FileResponse(path, headers={'Cache-Control': 'no-cache'})


@routes.post('/studio/image-delete')
async def image_delete(request):
    data = await request.json()
    try:
        return web.json_response(await asyncio.to_thread(storage.trash_image, data['image']))
    except (ValueError, OSError, KeyError) as error:
        return web.json_response({'error': str(error)}, status=400)


@routes.get('/studio/image-trash')
async def image_trash(request):
    return web.json_response(storage.image_trash_items())


@routes.post('/studio/image-restore')
async def image_restore(request):
    data = await request.json()
    try:
        return web.json_response({'image': await asyncio.to_thread(storage.restore_image, str(data['id']))})
    except (ValueError, OSError, KeyError) as error:
        return web.json_response({'error': str(error)}, status=400)


@routes.get('/studio/settings')
async def settings(request):
    return web.json_response(storage.read_settings())


@routes.post('/studio/settings')
async def set_settings(request):
    data = await request.json()
    try:
        if 'output_directory' in data:
            config = await asyncio.to_thread(storage.set_output_directory, str(data['output_directory']))
        else:
            with storage.LOCK:
                config = storage.read_settings()
                if 'triggers' in data:
                    config['triggers'].update({str(key): str(value) for key, value in data['triggers'].items()})
                for group in ['styles', 'actions', 'scenes']:
                    if group in data:
                        if not isinstance(data[group], list) or any(not isinstance(item, dict) or not all(isinstance(item.get(key), str) and item[key].strip() for key in ['id', 'name', 'prompt']) for item in data[group]):
                            raise ValueError('每个快捷标签需要名称和提示词。')
                        config[group] = data[group]
                storage.write_settings(config)
        return web.json_response(config)
    except (ValueError, OSError) as error:
        return web.json_response({'error': '设置未应用：' + str(error)}, status=400)


@routes.post('/studio/pick-directory')
async def pick_directory(request):
    try:
        result = await asyncio.to_thread(subprocess.run, [sys.executable, str(ROOT / 'folder_picker.py')], capture_output=True, text=True, encoding='utf-8', creationflags=subprocess.CREATE_NO_WINDOW, check=True)
        return web.json_response(json.loads(result.stdout))
    except (AttributeError, OSError, subprocess.CalledProcessError, ValueError):  # AttributeError: not Windows
        return web.json_response({'error': '文件夹选择器未打开，请直接在输入框填写路径。'}, status=400)


@routes.get('/studio/image')
async def image(request):
    try:
        path = storage.image_path(request.query.get('directory_id', 'default'), request.query.get('file', ''))
        if not path.is_file():
            raise web.HTTPNotFound()
        return web.FileResponse(path)
    except ValueError as error:
        raise web.HTTPBadRequest(text=str(error))


@routes.post('/studio/delete')
async def delete(request):
    data = await request.json()
    try:
        key = storage.trash_workflow(str(data['name']))
        return web.json_response({'id': key})
    except (ValueError, OSError) as error:
        return web.json_response({'error': str(error)}, status=400)


@routes.get('/studio/trash')
async def trash(request):
    return web.json_response(storage.trash_items())


@routes.post('/studio/restore')
async def restore(request):
    data = await request.json()
    try:
        return web.json_response({'name': storage.restore_workflow(str(data['id']))})
    except (ValueError, OSError) as error:
        return web.json_response({'error': str(error)}, status=400)


@routes.post('/studio/compose')
async def compose(request):
    data = await request.json()
    if compose_lock.locked():
        return web.json_response({'error': '正在整理另一条描述，请稍候。'}, status=409)
    try:
        async with compose_lock, GPU_LOCK:
            await prepare_text()
            return web.json_response(await asyncio.to_thread(prompt_model.compose, data))
    except (ValueError, OSError, KeyError, RuntimeError) as error:
        return web.json_response({'error': str(error)}, status=400)


@routes.post('/studio/compose-stream')
async def compose_stream(request):
    data = await request.json()
    if compose_lock.locked():
        return web.json_response({'error': '正在整理另一条描述，请稍候。'}, status=409)
    async with compose_lock, GPU_LOCK:
        try:
            await prepare_text()
        except (ValueError, OSError, RuntimeError) as error:
            return web.json_response({'error': str(error)}, status=409)
        response = web.StreamResponse(headers={'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store'})
        await response.prepare(request)
        loop = asyncio.get_running_loop()
        events = asyncio.Queue()

        def report(event):
            loop.call_soon_threadsafe(events.put_nowait, event)

        def work():
            try:
                result = prompt_model.compose(data, report)
                report({'type': 'result', 'result': result})
            except (ValueError, OSError, KeyError) as error:
                report({'type': 'error', 'error': str(error)})
            except Exception as error:
                # Always end the stream; otherwise the locks stay held and drawing is blocked too.
                logging.exception('Studio prompt organizing failed')
                report({'type': 'error', 'error': '整理时出现意外错误，请重试：' + str(error)})

        task = asyncio.create_task(asyncio.to_thread(work))
        try:
            while True:
                event = await events.get()
                await response.write((json.dumps(event, ensure_ascii=False) + '\n').encode('utf-8'))
                if event['type'] in {'result', 'error'}:
                    break
        except (ConnectionError, asyncio.CancelledError):
            pass
        finally:
            await asyncio.shield(task)
        return response


@routes.post('/studio/cancel')
async def cancel(request):
    queue = PromptServer.instance.prompt_queue
    running, pending = queue.get_current_queue()
    queue.wipe_queue()
    running, _ = queue.get_current_queue()
    if running:
        nodes.interrupt_processing()
    return web.json_response({'cancelled_pending': len(pending), 'interrupting': bool(running)})


@routes.get('/studio/queue')
async def queue_status(request):
    running, pending = PromptServer.instance.prompt_queue.get_current_queue()
    return web.json_response({'running': [item[1] for item in running], 'pending': [item[1] for item in pending]}, headers={'Cache-Control': 'no-store'})


@routes.post('/studio/save')
async def save(request):
    data = await request.json()
    name = str(data['name']).strip()
    if not name.endswith('.json'):
        name += '.json'
    try:
        path = storage.workflow_path(name)
    except ValueError as error:
        raise web.HTTPBadRequest(text=str(error))
    graph = data['workflow']
    if not isinstance(graph.get('nodes'), list):
        raise web.HTTPBadRequest(text='需要 ComfyUI 节点工作流格式')
    path.parent.mkdir(parents=True, exist_ok=True)
    if path.exists():
        backup = path.with_suffix('.json.studio-backup')
        backup.write_bytes(path.read_bytes())
    temporary = path.with_suffix('.json.tmp')
    temporary.write_text(json.dumps(graph, ensure_ascii=False, indent=2), encoding='utf-8')
    temporary.replace(path)
    return web.json_response({'name': name})



@routes.post('/studio/translate')
async def translate(request):
    data = await request.json()
    try:
        if 'texts' in data:
            texts = data['texts']
            if not isinstance(texts, list) or any(not isinstance(text, str) for text in texts):
                raise ValueError('翻译片段格式无效。')
            result = await asyncio.to_thread(translation.translate_fragments, texts, data.get('protected', []))
            return web.json_response({'texts': result, **translation.fragment_status(texts,result,data.get('protected',[]))})
        result = await asyncio.to_thread(translation.translate, str(data['text']), str(data.get('direction', 'zh-en')), data.get('protected', []))
        return web.json_response({'text': result, **(translation.fragment_status([str(data['text'])],[result],data.get('protected',[])) if data.get('direction')=='en-zh' else {})})
    except (OSError, ValueError, RuntimeError) as error:
        return web.json_response({'error': '本地翻译失败：' + str(error)}, status=400)


@routes.get('/studio/translation-lexicon')
async def translation_lexicon(request):
    return web.json_response(translation.GLOSSARY)


WEB_DIRECTORY = './web'

@routes.get('/studio/loras')
async def local_loras(request):
    return web.json_response(await asyncio.to_thread(lora_library.listing),headers={'Cache-Control':'no-store'})

@routes.get('/studio/lora-reference')
async def lora_reference(request):
    try:
        path=lora_library.reference_path(request.query['name'])
        if path:return web.FileResponse(path)
    except (ValueError,KeyError,OSError):pass
    raise web.HTTPNotFound()

@routes.post('/studio/lora-reference')
async def upload_lora_reference(request):
    try:
        name=request.query['name']
        if request.content_length and request.content_length>16*1024*1024:raise ValueError('参考图请小于 16 MB。')
        raw=await request.read()
        if len(raw)>16*1024*1024:raise ValueError('参考图请小于 16 MB。')
        await asyncio.to_thread(lora_library.save_reference,name,raw)
        return web.json_response({'saved':True})
    except (ValueError,KeyError,OSError) as error:return web.json_response({'error':str(error)},status=400)

@routes.post('/studio/lora-download')
async def download_lora(request):
    try:return web.json_response(lora_library.start((await request.json())['key']))
    except (ValueError,KeyError) as error:return web.json_response({'error':str(error)},status=400)

@routes.get('/studio/lora-download/{id}')
async def download_lora_status(request):
    try:return web.json_response(lora_library.status(request.match_info['id']),headers={'Cache-Control':'no-store'})
    except ValueError as error:return web.json_response({'error':str(error)},status=404)

@routes.post('/studio/lora-cancel')
async def cancel_lora_download(request):
    try:return web.json_response(lora_library.cancel((await request.json())['id']))
    except (ValueError,KeyError) as error:return web.json_response({'error':str(error)},status=400)

@routes.post('/studio/lora-delete')
async def delete_local_lora(request):
    if PromptServer.instance.prompt_queue.get_tasks_remaining():return web.json_response({'error':'请等绘图任务结束后再删除模型文件。'},status=409)
    try:return web.json_response(await asyncio.to_thread(lora_library.trash_file,(await request.json())['name']))
    except (ValueError,KeyError,OSError) as error:return web.json_response({'error':str(error)},status=400)

@routes.post('/studio/lora-restore')
async def restore_local_lora(request):
    try:return web.json_response(await asyncio.to_thread(lora_library.restore_file,(await request.json())['id']))
    except (ValueError,KeyError,OSError) as error:return web.json_response({'error':str(error)},status=400)

@routes.get('/studio/platform-auth')
async def platform_auth_status(request):
    return web.json_response(platform_auth.status(),headers={'Cache-Control':'no-store'})

@routes.post('/studio/platform-auth')
async def platform_auth_save(request):
    try:
        data=await request.json()
        result=await asyncio.to_thread(platform_auth.save,data.get('platform'),data.get('token',''),data.get('clear') is True)
        with lora_search.LOCK:lora_search.CACHE.clear()
        return web.json_response(result,headers={'Cache-Control':'no-store'})
    except (ValueError,OSError) as error:return web.json_response({'error':str(error)},status=400)

@routes.post('/studio/platform-auth-test')
async def platform_auth_test(request):
    try:
        data=await request.json()
        return web.json_response(await asyncio.to_thread(platform_auth.test,data.get('platform')),headers={'Cache-Control':'no-store'})
    except ValueError as error:return web.json_response({'error':str(error)},status=400)

@routes.get('/studio/prompt-presets')
async def prompt_presets_list(request):
    return web.json_response(await asyncio.to_thread(prompt_presets.listing),headers={'Cache-Control':'no-store'})

@routes.post('/studio/prompt-presets')
async def prompt_presets_save(request):
    try:return web.json_response(await asyncio.to_thread(prompt_presets.save,await request.json()),headers={'Cache-Control':'no-store'})
    except (ValueError,OSError,KeyError) as error:return web.json_response({'error':str(error)},status=400)

@routes.post('/studio/prompt-presets/delete')
async def prompt_presets_delete(request):
    try:return web.json_response(await asyncio.to_thread(prompt_presets.delete,(await request.json())['id']))
    except (ValueError,OSError,KeyError) as error:return web.json_response({'error':str(error)},status=400)

@routes.post('/studio/prompt-presets/restore')
async def prompt_presets_restore(request):
    try:return web.json_response(await asyncio.to_thread(prompt_presets.restore,(await request.json())['id']))
    except (ValueError,OSError,KeyError) as error:return web.json_response({'error':str(error)},status=400)

@routes.get('/studio/prompt-rules')
async def prompt_rule_options(request):
    return web.json_response(prompt_rules.catalog(),headers={'Cache-Control':'no-store'})

@routes.get('/studio/translation-config')
async def translation_config(request):
    return web.json_response({'protected_names':sorted(translation.PROTECTED_NAMES),'cache_version':'v7-en-zh','descriptive_pattern':translation.DESCRIPTIVE,'tag_labels':len(translation.GLOSSARY),'semantic_source':'yawiii/ComfyUI-Prompt-Assistant'})
