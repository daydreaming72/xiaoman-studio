import copy
import http.client
import json
import re
import time
import urllib.error
import urllib.request

from .prompt_groups import is_outfit, plain as plain_tag
from . import prompt_rules, semantic_support, prompt_conflicts

MODEL = 'qwen3:4b-instruct'
BASE = 'http://127.0.0.1:11434'
SCHEMA = {
    'type': 'object',
    'properties': {
        'positive': {'type': 'string'},
        'outfit': {'type': 'string'},
        'exclusions': {'type': 'array', 'items': {
            'type': 'object',
            'properties': {'source': {'type': 'string'}, 'tags': {'type': 'string'}},
            'required': ['source', 'tags'],
            'additionalProperties': False,
        }},
    },
    'required': ['positive', 'outfit', 'exclusions'],
    'additionalProperties': False,
}
SYSTEM = '''Translate the user's Chinese drawing description faithfully into concise English drawing tags.
Return JSON {"positive":"comma-separated drawing tags","outfit":"clothing and footwear tags","exclusions":[]}.
Include EVERY requested visual detail: subject, body features, clothing, accessories, actions, objects, scene, composition, lighting and style. Do not silently omit, sanitize, replace or moralize the user's vocabulary. Do not invent new subjects or details inside positive. Keep supplied English names and numeric weights unchanged. There is no fixed tag count.
The application preserves explicitly locked character traits, selected style/action/scene tags, exact LoRA triggers and the user's existing quality tags. You may omit duplicate locked terms from positive, but never omit additional requested details merely because they belong to the same category. Unlocked settings can be changed by the user's latest description.
outfit contains only clothing, sleeves, footwear and similar garment details used now. Preserve locked_outfit only where it does not conflict with the latest idea. An explicit outfit change REPLACES incompatible previous garments, even when locked. Keep unrelated footwear and accessories; do not combine incompatible old and new garments. If idea has no outfit change, reuse current_outfit. Empty current_outfit remains empty unless idea specifies clothing. Also include the chosen outfit in positive. Accessories and other settings are separate from clothing. Keep non-conflicting locked_other_settings; current_other_settings are editable references, not prohibitions.
explicit_exclusions contains verbatim exclusion requests. If empty, exclusions MUST be []. Otherwise translate EVERY request into {"source":"the exact supplied request","tags":"English tags for ONLY its excluded objects"}. Example: 不要文字和水印 means text, watermark. 不要文字 alone means text only. Never infer unrelated exclusions.
Do not add default content exclusions, censorship or safe-for-work instructions to either prompt. Existing quality/anatomy corrections are retained by the application. Other exclusions are added only when explicitly requested. Output drawing tags only, with no explanations, apologies, reasoning or markdown.'''


EXCLUSION_CUE = re.compile(r'(?:不要|不想要|不需要|避免|排除|去掉|移除|禁止|别(?:画|加|放|带|穿|戴|用|显示|出现|包含)|不出现|不包含|不显示|不添加|不穿|不戴|不用|没有|无(?=水印|文字|字幕|字样|背景|人|车)|\bwithout\b|\bexclude\b|\bavoid\b|\bno\b|\bdo not\b)\s*([^，,。；;！!？?\n]*)', re.I)
CONTENT_EXCLUSION_WORDS = {
    'nsfw': ('nsfw', '成人', '色情', '露骨'),
    'nude': ('nude', 'nudity', 'naked', '裸'),
    'nudity': ('nude', 'nudity', 'naked', '裸'),
    'naked': ('nude', 'nudity', 'naked', '裸'),
    'nipples': ('nipples', '乳头', '露点'),
    'sfw': ('sfw', 'safe for work', '全年龄', '安全内容'),
    'censored': ('censor', '审查', '打码', '遮挡'),
    'watermark': ('watermark', '水印'),
    'text': ('text', '文字', '文本', '字样', '字幕'),
}


def split_tags(text):
    return [part.strip() for part in re.split(r'[,，](?![^()]*\))', text) if part.strip()]



def without_locked_negatives(text, character):
    def plain(tag):
        return re.sub(r':[+-]?(?:\d*\.?\d+)\)$', '', tag.lstrip('(')).strip().lower()
    locked = {plain(tag) for tag in split_tags(character)}
    return ', '.join(tag for tag in split_tags(text) if plain(tag) not in locked)


def protected_tokens(text, explicit=''):
    tokens = [part.strip() for part in re.split(r'[,，;；\n]', explicit) if part.strip()]
    for match in re.finditer(r'\([^()\n]+:[+-]?(?:\d*\.?\d+)\)', text):
        if not re.search('[\u3400-\u9fff]', match.group()):
            tokens.append(match.group())
    for match in re.finditer(r'(?<![\w])(?:[A-Za-z][\w.-]*_)[\w.()\-]+', text):
        tokens.append(match.group().rstrip('.,'))
    return list(dict.fromkeys(tokens))


def merge_tags(*blocks):
    result = []
    seen = set()
    for block in blocks:
        for tag in split_tags(block):
            if tag.lower() not in seen:
                result.append(tag)
                seen.add(tag.lower())
    return ', '.join(result)


def requested_exclusions(items, idea):
    result = []
    for item in items:
        if not isinstance(item, dict) or not isinstance(item.get('source'), str) or not isinstance(item.get('tags'), str):
            continue
        source = item['source'].strip()
        if not source or source not in idea:
            continue
        excluded = ' '.join(match.group(1) for match in EXCLUSION_CUE.finditer(source)).lower()
        if not excluded.strip():
            continue
        for tag in split_tags(item['tags']):
            plain = re.sub(r':[+-]?(?:\d*\.?\d+)\)$', '', tag.lstrip('(')).strip().lower()
            words = CONTENT_EXCLUSION_WORDS.get(plain)
            if words and not any(word in excluded for word in words):
                continue
            result.append(tag)
    return ', '.join(result)



def compose(data, progress=None):
    idea = str(data.get('idea', '')).strip()
    if not idea:
        raise ValueError('请先输入你想画的内容。')
    rules = prompt_rules.normalize(data.get('prompt_rules'))
    positive = str(data.get('positive', ''))
    negative = str(data.get('negative', ''))
    explicit = str(data.get('triggers', ''))
    character = str(data.get('character', '')).strip()
    outfit = str(data.get('outfit', '')).strip()
    if 'outfit' not in data:
        outfit = ', '.join(tag for tag in split_tags(character) if is_outfit(tag))
        character = ', '.join(tag for tag in split_tags(character) if not is_outfit(tag))
    outfit_locked = bool(data.get('outfit_locked', False))
    other = str(data.get('other_features', '')).strip()
    other_locked = bool(data.get('other_locked', False))
    explicit_tags = {tag.lower() for tag in protected_tokens('', explicit)}
    protected_positive = [tag for tag in protected_tokens(positive, explicit) if outfit_locked or not is_outfit(tag) or tag.lower() in explicit_tags]
    protected_positive += protected_tokens(idea)
    style = str(data.get('style', '')).strip()
    quick_tags = str(data.get('quick_tags', '')).strip()
    locked = split_tags(character) + split_tags(style) + split_tags(quick_tags) + (split_tags(outfit) if outfit_locked else []) + (split_tags(other) if other_locked else [])
    protected_positive = list(dict.fromkeys(protected_positive + locked))
    exclusions = list(dict.fromkeys(match.group().strip() for match in EXCLUSION_CUE.finditer(idea) if match.group(1).strip()))
    context = {'idea': idea, 'locked_character': character, 'locked_style': style, 'locked_action_scene_tags': quick_tags, 'protected_trigger_words': str(data.get('triggers', '')), 'explicit_exclusions': exclusions, 'current_outfit': outfit, 'locked_outfit': outfit if outfit_locked else '', 'current_other_settings': other, 'locked_other_settings': other if other_locked else ''}
    if not rules['explicit_exclusions']:exclusions=[]
    allowed_additions={group['id']:group['description'] for group in prompt_rules.POSITIVE if group['id'] in rules['positive']}
    if rules['enabled'] and rules['adult_additions']:allowed_additions['adult']=prompt_rules.ADULT['description']
    context['allowed_positive_additions']=allowed_additions
    context['explicit_exclusion_translation_enabled']=rules['explicit_exclusions']
    context['explicit_exclusions']=exclusions
    schema = copy.deepcopy(SCHEMA)
    schema['properties']['positive_additions']={'type':'object','properties':{key:{'type':'string','maxLength':400} for key in allowed_additions},'required':list(allowed_additions),'additionalProperties':False}
    schema['required'].append('positive_additions')
    exclusion_schema = schema['properties']['exclusions']
    exclusion_schema.update(minItems=len(exclusions), maxItems=len(exclusions))
    if exclusions:
        exclusion_schema['items']['properties']['source']['enum'] = exclusions
        exclusion_schema['items']['properties']['tags']['minLength'] = 1
    semantic_system,semantic_mode = semantic_support.configure(data,schema,context)
    conflict_candidates=prompt_conflicts.setup(schema,context,list(dict.fromkeys(protected_positive + split_tags(outfit))),split_tags(negative),split_tags(explicit))
    payload = {
        'model': MODEL,
        'messages': [{'role': 'system', 'content': (SYSTEM if semantic_mode=='faithful' else SYSTEM.replace('Return JSON {"positive":"comma-separated drawing tags","outfit":"clothing and footwear tags","exclusions":[]}.','Return JSON matching the supplied schema.').replace('inside positive','inside translated_details').replace('into positive','into translated_details')) + semantic_system + RULE_SYSTEM + prompt_conflicts.SYSTEM}, {'role': 'user', 'content': json.dumps(context, ensure_ascii=False)}],
        'format': schema,
        'stream': True,
        'think': False,
        'keep_alive': '60s',
        'options': {'num_ctx': 4096 if conflict_candidates or semantic_mode=='structured' or allowed_additions or len(idea)>600 else 2048, 'num_predict': max(768+100*len(allowed_additions), min(2048, len(idea) * 3)), 'temperature': 0.15, 'repeat_penalty': 1.1},
    }
    request = urllib.request.Request(BASE + '/api/chat', json.dumps(payload).encode('utf-8'), {'Content-Type': 'application/json'})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    started = time.monotonic()
    if progress:
        progress({'type': 'stage', 'stage': 'loading', 'message': '正在载入本地模型并读取描述…'})
    try:
        with opener.open(request, timeout=240) as response:
            pieces = []
            result = {}
            characters = 0
            for line in response:
                if not line.strip():
                    continue
                result = json.loads(line)
                if result.get('error'):
                    raise ValueError(result['error'])
                piece = result.get('message', {}).get('content', '')
                if piece:
                    pieces.append(piece)
                    characters += len(piece)
                    if progress:
                        progress({'type': 'progress', 'stage': 'generating', 'characters': characters, 'elapsed': round(time.monotonic() - started)})
    except urllib.error.HTTPError as error:
        detail = error.read().decode('utf-8', errors='replace')
        raise ValueError('本地语言模型返回错误：' + detail) from error
    except urllib.error.URLError as error:
        raise ValueError('本地语言模型未连接。请重新双击桌面工作台，启动 Ollama 后重试。') from error
    except (http.client.HTTPException, ConnectionError) as error:
        raise ValueError('本地语言模型中途断开，请重试；原提示词未修改。') from error
    if result.get('done_reason') == 'length':
        raise ValueError('描述内容过长，模型输出尚未完成；请缩短描述或分次整理。')
    answer = json.loads(''.join(pieces))
    if not isinstance(answer, dict):
        raise ValueError('模型未返回有效提示词，请重试。')
    if semantic_mode=='structured':
        details=answer.get('translated_details')
        if not isinstance(details,dict) or set(details)!=set(context['source_details']) or any(not isinstance(value,str) for value in details.values()):raise ValueError('模型未完整对应原始描述，请重试；原提示词未修改。')
        answer['positive']=merge_tags(*[details[key] for key in context['source_details']])
    if not isinstance(answer.get('positive'), str) or not isinstance(answer.get('outfit'), str) or not isinstance(answer.get('exclusions'), list):
        raise ValueError('模型未返回有效提示词，请重试。')
    overridden=answer.get('overridden_tags')
    if not isinstance(overridden,list) or any(not isinstance(tag,str) or tag not in conflict_candidates for tag in overridden):raise ValueError('模型未正确返回冲突标签，请重试；原提示词未修改。')
    overridden=prompt_conflicts.resolve(overridden,conflict_candidates,split_tags(negative),split_tags(answer['positive']),split_tags(requested_exclusions(answer['exclusions'],idea)))
    negative_keys={prompt_conflicts.key(tag) for tag in split_tags(negative)}
    overridden_negative=[tag for tag in overridden if prompt_conflicts.key(tag) in negative_keys]
    overridden=[tag for tag in overridden if prompt_conflicts.key(tag) not in negative_keys]
    removed={prompt_conflicts.key(tag) for tag in overridden}
    removed_negative={prompt_conflicts.key(tag) for tag in overridden_negative}
    def keep(text):return ', '.join(tag for tag in split_tags(text) if prompt_conflicts.key(tag) not in removed)
    protected_positive=[tag for tag in protected_positive if prompt_conflicts.key(tag) not in removed]
    character=keep(character);style=keep(style);quick_tags=keep(quick_tags);other=keep(other);negative=', '.join(tag for tag in split_tags(negative) if prompt_conflicts.key(tag) not in removed_negative)
    outfit_changed=any(prompt_conflicts.key(tag) in removed for tag in split_tags(outfit))
    outfit=keep(outfit)
    answer['positive']=keep(answer['positive']);answer['outfit']=keep(answer['outfit'])
    qualities = [tag for tag in split_tags(positive) if tag.lower() in {'masterpiece', 'best quality', 'amazing quality', 'high quality', 'very aesthetic', 'absurdres', 'highres', 'high detail'}]
    additions=answer.get('positive_additions')
    if not isinstance(additions,dict) or any(key not in allowed_additions or not isinstance(value,str) for key,value in additions.items()):raise ValueError('模型返回的补充内容超出所选范围，请重试；原提示词未修改。')
    additions={key:keep(value) for key,value in additions.items()}
    delta = merge_tags(answer['positive'], *[additions.get(key,'') for key in allowed_additions])
    chosen_outfit = outfit if outfit_locked and not outfit_changed else merge_tags(', '.join(tag for tag in split_tags(answer['outfit'] + ', ' + delta) if is_outfit(tag)))
    final_positive = merge_tags(', '.join(protected_positive), ', '.join(qualities), delta, answer['outfit'], chosen_outfit)
    requested = requested_exclusions(answer['exclusions'], idea)
    basic=[];existing={plain_tag(tag).lower() for tag in split_tags(negative)}
    for tag in prompt_rules.negative_tags(rules):
        if prompt_conflicts.key(tag) in removed_negative:continue
        if plain_tag(tag).lower() not in existing:basic.append(tag);existing.add(plain_tag(tag).lower())
    final_negative = without_locked_negatives(merge_tags(negative, ', '.join(basic), requested), character + ', ' + style + ', ' + quick_tags + ', ' + chosen_outfit + (', ' + other if other_locked else ''))
    if not final_positive.strip():
        raise ValueError('没有有效提示词，请补充要绘制的内容。')
    return {
        'positive': final_positive,
        'negative': final_negative,
        'outfit': chosen_outfit,
        'character':character,
        'other_features':other,
        'overridden_tags':overridden,
        'overridden_negative_tags':overridden_negative,
        'prompt_rules':rules,
        'base_negative_added':basic,
        'protected': protected_positive,
        'model': MODEL,
        'understanding': str(answer.get('understanding','')),
        'semantic_mode':semantic_mode,
        'positive_additions':{key:value for key,value in additions.items() if value.strip()},
        'metrics': {'seconds': round(time.monotonic() - started, 2), 'new_tags': len(split_tags(delta)), 'generated_tokens': result.get('eval_count', 0)},
    }


RULE_SYSTEM = """
The positive field is a FAITHFUL TRANSLATION of idea, NOT a place for imagined embellishments. Put only explicitly requested details into positive. Preserve requested clothing, body traits, style, literal names and weights regardless of which automatic addition categories are enabled.
Return the extra JSON object positive_additions. Its ONLY keys are the allowed_positive_additions IDs supplied in context. Each value contains optional English refinements ONLY from that category, or an empty string when none are useful. Never put an unrequested refinement inside positive to bypass these rules. If allowed_positive_additions is empty, positive_additions MUST be {} and no new scene, lighting, style, clothes, pose or body detail may be invented.
Keep locked traits and selected styles/actions/scenes unless the latest idea explicitly changes them. The latest explicit requirement has priority over conflicting locks. outfit may reuse current_outfit or translate an explicit outfit change; it must not invent garments unless the outfit automatic addition category is enabled. Negative requests must never become positive subjects. When explicit_exclusion_translation_enabled is false, exclusions MUST be [] even if idea contains an exclusion request. Only the adult addition channel may contain adult-oriented embellishments. When that channel is absent, never invent adult-oriented details through another category or positive. This switch does not remove explicitly supplied words and must never cause automatic sfw, nsfw, nude or censorship exclusions. Adult-oriented additions are permitted only for clearly adult subjects; unknown or ambiguous age must not be assumed adult. The application independently supplies only the user's selected quality/anatomy correction categories; do not invent extra negative exclusions.
"""
