import hashlib
import heapq
import json
import os
import shutil
import tempfile
import threading
import uuid
from pathlib import Path

import folder_paths
from PIL import Image

STATE = Path(folder_paths.get_user_directory()) / 'default' / 'xiaoman_studio'
STATE.mkdir(parents=True, exist_ok=True)
CONFIG = STATE / 'settings.json'
WORKFLOWS = Path(folder_paths.get_user_directory()) / 'default' / 'workflows'
TRASH = STATE / 'workflow-trash'
LOCK = threading.RLock()
IMAGE_TYPES = {'.png', '.jpg', '.jpeg', '.webp'}
IMAGE_TRASH = STATE / 'image-trash'
THUMBS = STATE / 'thumbnails'
THUMB_LIMIT = 300


def read_settings():
    with LOCK:
        data = json.loads(CONFIG.read_text(encoding='utf-8')) if CONFIG.exists() else {}
        data.setdefault('directories', {})
        data['directories']['default'] = folder_paths.get_output_directory()
        data.setdefault('directory_id', 'default')
        data.setdefault('triggers', {})
        data.setdefault('styles', [
            {'id': 'anime', 'name': '动漫插画', 'prompt': 'anime illustration, clean lineart, cel shading'},
            {'id': 'flat', 'name': '平涂立绘', 'prompt': 'flat color, character illustration, clean lineart, simple shading'},
            {'id': 'paint', 'name': '细腻厚涂', 'prompt': 'painterly, delicate brushwork, soft shading'},
            {'id': 'watercolor', 'name': '水彩', 'prompt': 'watercolor painting, soft color washes, paper texture'},
        ])
        data.setdefault('actions', [
            {'id': 'standing', 'name': '站立', 'prompt': 'standing'},
            {'id': 'sitting', 'name': '坐着', 'prompt': 'sitting'},
            {'id': 'walking', 'name': '行走', 'prompt': 'walking'},
            {'id': 'bed', 'name': '躺在床上', 'prompt': 'lying on bed'},
            {'id': 'back', 'name': '仰躺', 'prompt': 'lying on back'},
            {'id': 'side', 'name': '侧躺', 'prompt': 'lying on side'},
        ])
        data.setdefault('scenes', [
            {'id': 'bedroom', 'name': '卧室', 'prompt': 'bedroom, soft indoor lighting'},
            {'id': 'park', 'name': '公园', 'prompt': 'park, trees, outdoor scenery'},
            {'id': 'cafe', 'name': '咖啡馆', 'prompt': 'cafe interior, window light'},
            {'id': 'beach', 'name': '海边', 'prompt': 'beach, ocean, seaside'},
            {'id': 'street', 'name': '夜晚街道', 'prompt': 'city street at night, street lights'},
            {'id': 'plain', 'name': '纯色背景', 'prompt': 'simple background, solid color background'},
        ])
        return data


def write_settings(data):
    with LOCK:
        temporary = CONFIG.with_suffix('.tmp')
        temporary.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf-8')
        temporary.replace(CONFIG)


def output_directory(directory_id):
    directories = read_settings()['directories']
    if directory_id not in directories:
        raise ValueError('保存目录尚未登记，请先在工作台应用该目录。')
    return Path(directories[directory_id]).resolve()


def set_output_directory(value):
    path = Path(value.strip()).expanduser()
    if not path.is_absolute() or str(path).startswith(('\\\\', '//')):
        raise ValueError('请输入本机的绝对文件夹路径，例如 D:\\绘图作品。')
    path = path.resolve()
    path.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(prefix='.studio-write-test-', dir=path):
        pass
    with LOCK:
        data = read_settings()
        directory_id = next((key for key, val in data['directories'].items() if Path(val).resolve() == path), uuid.uuid4().hex)
        data['directories'][directory_id] = str(path)
        data['directory_id'] = directory_id
        write_settings(data)
        return data


def workflow_path(name):
    path = (WORKFLOWS / name).resolve()
    if not name.endswith('.json') or not path.is_relative_to(WORKFLOWS.resolve()) or path == WORKFLOWS.resolve():
        raise ValueError('工作流名称无效。')
    return path


def trash_workflow(name):
    path = workflow_path(name)
    if not path.is_file():
        raise FileNotFoundError('工作流不存在或已被删除。')
    TRASH.mkdir(parents=True, exist_ok=True)
    key = uuid.uuid4().hex
    (TRASH / (key + '.meta')).write_text(json.dumps({'name': name}, ensure_ascii=False), encoding='utf-8')
    path.replace(TRASH / (key + '.json'))
    return key


def trash_items():
    if not TRASH.exists():
        return []
    return [{'id': p.stem, 'name': json.loads(p.with_suffix('.meta').read_text(encoding='utf-8'))['name']} for p in sorted(TRASH.glob('*.json'), key=lambda p: p.stat().st_mtime, reverse=True)]


def restore_workflow(key):
    if not key.isalnum():
        raise ValueError('回收记录无效。')
    path = TRASH / (key + '.json')
    if not path.is_file():
        raise FileNotFoundError('回收记录不存在。')
    name = json.loads(path.with_suffix('.meta').read_text(encoding='utf-8'))['name']
    target = workflow_path(name)
    if target.exists():
        raise FileExistsError('已有同名工作流，请先给已有工作流另存名称。')
    target.parent.mkdir(parents=True, exist_ok=True)
    path.replace(target)
    path.with_suffix('.meta').unlink()
    return name


def image_path(directory_id, relative):
    root = output_directory(directory_id)
    path = (root / relative).resolve()
    if not path.is_relative_to(root) or path.suffix.lower() not in IMAGE_TYPES:
        raise ValueError('图片路径无效。')
    return path


def resolve_image(image):
    if image.get('directory_id'):
        root = output_directory(str(image['directory_id']))
    elif image.get('type', 'output') == 'output':
        root = Path(folder_paths.get_output_directory()).resolve()
    elif image.get('type') == 'temp':
        root = Path(folder_paths.get_temp_directory()).resolve()
    else:
        raise ValueError('只可删除生成图片。')
    relative = Path(str(image.get('subfolder', ''))) / str(image.get('filename', ''))
    path = (root / relative).resolve()
    if not path.is_relative_to(root) or path.suffix.lower() not in IMAGE_TYPES:
        raise ValueError('图片路径无效。')
    return path


def trash_image(image):
    source = resolve_image(image)
    if not source.is_file():
        raise FileNotFoundError('图片已被删除或移动。')
    IMAGE_TRASH.mkdir(parents=True, exist_ok=True)
    key = uuid.uuid4().hex
    image = {field: image[field] for field in ['filename', 'subfolder', 'type', 'directory_id'] if field in image}
    record = {'id': key, 'image': image, 'original_path': str(source)}
    metadata = IMAGE_TRASH / (key + '.meta')
    target = IMAGE_TRASH / (key + source.suffix.lower())
    record['stored_name'] = target.name
    metadata.write_text(json.dumps(record, ensure_ascii=False), encoding='utf-8')
    try:
        shutil.move(str(source), str(target))
    except OSError:
        metadata.unlink()
        raise
    return record


def image_trash_items():
    if not IMAGE_TRASH.exists():
        return []
    return [json.loads(path.read_text(encoding='utf-8')) for path in sorted(IMAGE_TRASH.glob('*.meta'), key=lambda p: p.stat().st_mtime, reverse=True)]


def restore_image(key):
    if not key.isalnum():
        raise ValueError('回收记录无效。')
    metadata = IMAGE_TRASH / (key + '.meta')
    record = json.loads(metadata.read_text(encoding='utf-8'))
    target = resolve_image(record['image'])
    source = (IMAGE_TRASH / record['stored_name']).resolve()
    if source.parent != IMAGE_TRASH.resolve() or not source.is_file():
        raise ValueError('回收记录无效。')
    if target.exists():
        raise FileExistsError('原位置已有同名图片，未覆盖。')
    target.parent.mkdir(parents=True, exist_ok=True)
    shutil.move(str(source), str(target))
    metadata.unlink()
    return record['image']


def existing_images(images):
    result = []
    for image in images:
        try:
            if resolve_image(image).is_file():
                result.append(image)
        except (ValueError, OSError):
            continue
    return result


def thumbnail(image):
    """Small cached preview, so the gallery does not decode 30 full-size PNG files."""
    source = resolve_image(image)
    info = source.stat()
    key = hashlib.sha256(f'{source}|{info.st_mtime_ns}|{info.st_size}'.encode()).hexdigest()
    target = THUMBS / (key + '.webp')
    if target.is_file():
        return target
    THUMBS.mkdir(parents=True, exist_ok=True)
    temporary = THUMBS / (uuid.uuid4().hex + '.tmp')
    try:
        with Image.open(source) as picture:
            picture.thumbnail((384, 384))
            picture.convert('RGBA' if 'A' in picture.getbands() else 'RGB').save(temporary, format='WEBP', quality=82)
        temporary.replace(target)
    finally:
        temporary.unlink(missing_ok=True)
    with LOCK:
        cached = [(path.stat().st_mtime, path) for path in THUMBS.glob('*.webp') if path.is_file()]
        for _, path in sorted(cached, key=lambda item: item[0])[:-THUMB_LIMIT]:
            path.unlink(missing_ok=True)
    return target


def scan_images(root):
    """Yield (modified, path) using directory entries; links are not followed."""
    pending = [root]
    while pending:
        try:
            with os.scandir(pending.pop()) as entries:
                for entry in entries:
                    try:
                        if entry.is_symlink() or getattr(entry, 'is_junction', bool)():
                            continue
                        if entry.is_dir(follow_symlinks=False):
                            pending.append(entry.path)
                        elif os.path.splitext(entry.name)[1].lower() in IMAGE_TYPES:
                            yield entry.stat().st_mtime, entry.path
                    except OSError:
                        continue
        except OSError:
            continue


def recent_images():
    images = []
    seen = set()
    for key, directory in read_settings()['directories'].items():
        root = Path(directory).resolve()
        if root in seen or not root.exists():
            continue
        seen.add(root)
        images.extend((modified, path, key, root) for modified, path in heapq.nlargest(30, scan_images(root)))
    result = []
    for _, name, key, root in heapq.nlargest(30, images, key=lambda item: item[0]):
        path = Path(name)
        result.append({'filename': path.name, 'subfolder': path.parent.relative_to(root).as_posix(), 'directory_id': key, 'type': 'output'})
    return result
