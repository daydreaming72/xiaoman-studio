"""Local tag labels and scoped Prompt Assistant guidance (see vendor NOTICE)."""
import json
import re
from pathlib import Path

ROOT = Path(__file__).parent / 'vendor' / 'prompt_assistant'


def tag_labels():
    labels = {}

    def visit(node):
        for chinese, value in node.items():
            if isinstance(value, dict):
                visit(value)
            elif isinstance(value, str) and re.search('[\u3400-\u9fff]', chinese):
                # A label for a bundle must never be assigned to each separate tag.
                if not re.search(r'[,，;\n]', value):
                    normalized = re.sub(r'\s+', ' ', value.replace('_', ' ')).strip().lower()
                    if normalized:
                        labels.setdefault(normalized, chinese)

    visit(json.loads((ROOT / 'tags_template.json').read_text(encoding='utf-8')))
    return labels


GUIDANCE = json.loads((ROOT / 'tag_guidance.json').read_text(encoding='utf-8'))['guidance']
SEMANTIC_SYSTEM = '''
理解中文口语的主语、动作对象和空间关系，正确区分发色、瞳色与服装颜色。用户明确要求更换服装时，即使旧服装已锁定也以本次描述为准；保留角色身份和不冲突的设定，替换冲突的旧服装。understanding 用一句简短中文归纳用户要求。positive 逐项翻译原始描述；翻译完即结束该字段，禁止继续罗列未要求的细节或否定词。只在允许的 positive_additions 类别内扩写。所有生成标签用英文，专名和已有权重保留。''' 



def configure(data, schema, context):
    mode = str(data.get('semantic_mode', 'structured'))
    if mode not in ('faithful', 'structured'):
        raise ValueError('未知语义整理模式。')
    instruction = str(data.get('semantic_instruction', '')).strip()
    if len(instruction) > 2000:
        raise ValueError('自定义理解说明请控制在 2000 字以内。')
    context['user_interpretation_notes'] = instruction
    context['semantic_mode'] = mode
    if mode == 'faithful':
        return '', mode
    # Fixed source keys discourage an open-ended tag stream and require coverage.
    from .prompt_model import EXCLUSION_CUE
    fragments=[EXCLUSION_CUE.sub('',value).strip() for value in re.split(r'[，,、。；;！!？?\n](?![^()]*\))',str(data.get('idea','')))]
    fragments=[value for value in fragments if value]
    details={f'd{i}':value for i,value in enumerate(fragments)}
    context['source_details']=details
    schema['properties'].pop('positive',None)
    schema['required'].remove('positive')
    schema['properties']['translated_details']={'type':'object','properties':{key:{'type':'string','maxLength':max(100,len(value)*12)} for key,value in details.items()},'required':list(details),'additionalProperties':False}
    schema['required'].append('translated_details')
    schema['properties']['understanding'] = {'type': 'string', 'maxLength': 120}
    schema['required'].insert(0, 'understanding')
    return SEMANTIC_SYSTEM + '\n' + GUIDANCE + '\nSTRUCTURED MODE: Instead of positive, return translated_details with exactly the source_details keys. Translate EVERY detail in each source value into concise English drawing tags without adding new details. Translate completely even when a similar locked trait already exists: long purple hair must include long hair as well as purple hair. After translating that source value, END that string immediately. Do not repeat the whole scene in each field. understanding summarizes the user briefly in Chinese. For positive_additions, selected categories are explicit permission to INVENT a few compatible visual details that are NOT in source_details. Add at least one useful new detail when there are selected categories, unless they all conflict with the user or locks. Do not merely repeat a source detail as an addition. Keep each category concise. Literal-translation constraints apply to translated_details, not to allowed positive_additions. Outfit and exclusions keep their existing meaning. Follow the supplied JSON schema.', mode
