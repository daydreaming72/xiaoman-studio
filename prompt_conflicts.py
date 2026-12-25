"""The latest description overrides old descriptive tags, never LoRA identity tokens."""
import re
from .semantic_support import tag_labels
from .prompt_groups import is_outfit

LABELS = tag_labels()
DESCRIPTIVE = re.compile(r'\b(?:hair|eyes?|dress|shirt|skirt|pants|jacket|coat|sleeves?|shoes?|boots?|gloves?|socks?|uniform|ribbons?|choker|necklace|skin|breasts?|lighting|light|shading|style|painting|illustration|background|standing|sitting|lying|walking|running|smiling|smile|indoors|outdoors)\b', re.I)


def key(tag):
    value = re.sub(r'^\((.+):[+-]?(?:\d*\.?\d+)\)$', r'\1', tag.strip())
    return re.sub(r'\s+', ' ', value.replace('_', ' ')).strip().lower()


def identity(tag):
    value = key(tag)
    return value not in LABELS and not DESCRIPTIVE.search(value) and not is_outfit(value)


def setup(schema, context, retained, negative, explicit):
    immutable = {key(tag) for tag in explicit if identity(tag)}
    immutable.update(key(tag) for tag in retained if identity(tag) and re.search(r'[_\d]|:[\d.]', tag))
    candidates = list(dict.fromkeys(tag for tag in [*retained, *negative] if key(tag) not in immutable))
    schema['properties']['overridden_tags'] = {'type': 'array', 'items': {'type': 'string', 'enum': candidates} if candidates else {'type': 'string'}, 'maxItems': len(candidates)}
    schema['required'].append('overridden_tags')
    context['overridable_existing_tags'] = candidates
    context['immutable_identity_tags'] = [tag for tag in retained if key(tag) in immutable]
    context['current_negative_tags'] = negative
    return candidates


SYSTEM = '''
PRIORITY: The user's latest idea overrides conflicting OLD descriptive tags, even if those tags appear in locked_character, locked_outfit, locked_other_settings, selected style/action/scene tags, or protected_trigger_words. Locks preserve only non-conflicting details. LoRA identity names in immutable_identity_tags remain exact.
Return overridden_tags: select the EXACT old tag strings from overridable_existing_tags that conflict with the user's explicit latest requirements. Include conflicting negative tags too: when the user wants a hat, old negative "hat" must be removed. Do not delete unrelated old tags. Examples: sitting overrides standing; red hair overrides purple hair; a blue dress overrides white dress even if outfit was locked; watercolor overrides an explicitly incompatible old oil-painting style. Weighted and underscore variants also count. Do not override anything merely because it was not mentioned.
Translate the latest idea without keeping contradictory old attributes. outfit MUST reflect the new clothing request even if locked_outfit contains old clothing. Optional additions must obey the latest idea. Never include a removed old tag again in positive, outfit or additions.
'''


def slots(tag):
    value = key(tag)
    result = {}
    colors = r'black|white|red|blue|green|purple|pink|silver|golden|blonde|brown|orange|yellow|gray|grey'
    for noun in ('hair', 'eyes'):
        match = re.search(r'\b(' + colors + r')(?:\s+(?:long|short|medium|colored))*\s+' + noun + r'\b', value)
        if match: result[noun + '_color'] = match.group(1)
    match=re.search(r'\b(long|short|medium)(?:\s+(?:red|purple|blue|black|white|silver|blonde|brown|pink))*\s+hair\b',value)
    if match:result['hair_length']=match.group(1)
    for name, pattern in {
        'pose': r'\b(standing|sitting|lying|walking|running|kneeling)\b',
        'medium': r'\b(watercolor|oil painting|photorealistic|photograph|pixel art)\b',
        'location': r'\b(bedroom|park|beach|forest|street|cafe|library|bathroom|kitchen)\b',
    }.items():
        match = re.search(pattern, value)
        if match: result[name] = match.group(1)
    # Garments and accessories only replace the same kind, preserving shoes etc.
    for noun in ('dress','shirt','skirt','pants','jacket','coat','shoes','boots','hat','choker','necklace','ribbon','gloves','socks'):
        if re.search(r'\b'+noun+r'\b',value):result['item:'+noun]=re.sub(r'^(?:wearing|a|an)\s+','',value)
    return result


def garment_areas(tag):
    """Garment coverage allows a dress to be replaced by a shirt and trousers.

    Footwear and accessories remain independent of the main outfit.
    """
    value = key(tag)
    areas = set()
    for area, pattern in {
        'upper': r'\b(?:shirt|t shirt|t-shirt|blouse|sweater|hoodie|cardigan|vest)\b',
        'outer': r'\b(?:jacket|coat)\b',
        'lower': r'\b(?:skirt|pants|trousers|jeans|shorts)\b',
        'full': r'\b(?:dress|uniform|kimono|yukata|robe|jumpsuit|overalls)\b',
        'feet': r'\b(?:shoes?|boots?|heels?|sandals?)\b',
        'legs': r'\b(?:socks?|stockings?|thighhighs?|pantyhose)\b',
        'hands': r'\bgloves?\b',
    }.items():
        if re.search(pattern, value):
            areas.update(('upper', 'lower') if area == 'full' else (area,))
    return areas


def resolve(model_removed, candidates, negative, latest, exclusions=()):
    """Catch common exclusive slots and reject deletion of unrelated corrections."""
    requested = {}
    for tag in latest:
        for name, value in slots(tag).items(): requested.setdefault(name, set()).add(value)
    negatives = {key(tag) for tag in negative}
    selected = {key(tag) for tag in model_removed}
    latest_keys = {key(tag) for tag in latest}
    new_garments = [(key(tag), garment_areas(tag)) for tag in latest]

    def wanted(tag):
        value = key(tag)
        return any(re.search(r'(?<!\w)' + re.escape(value) + r'(?!\w)', key(new)) for new in latest)

    # A small model can over-select old tags. Require an actual replacement or
    # explicit exclusion instead of letting it erase unmentioned traits.
    def excluded(tag):
        return any(re.search(r'(?<!\w)'+re.escape(key(word))+r'(?!\w)',key(tag)) for word in exclusions)
    removed = []
    for tag in candidates:
        old_slots = slots(tag)
        conflicts = any(name in requested and value not in requested[name] for name, value in old_slots.items())
        coverage = garment_areas(tag)
        replacement = key(tag) not in latest_keys and any(
            coverage & areas and value != key(tag) for value, areas in new_garments)
        # Only accept the model's extra removals for recognized garment details
        # with a demonstrated clothing replacement; never delete arbitrary traits.
        model_clothing_conflict = (key(tag) in selected and is_outfit(key(tag))
                                  and key(tag) not in latest_keys and not coverage
                                  and any(areas & {'upper', 'lower'} for _, areas in new_garments))
        if (key(tag) in negatives and wanted(tag)) or (key(tag) not in negatives and (conflicts or replacement or model_clothing_conflict or excluded(tag))):
            removed.append(tag)
    return list(dict.fromkeys(removed))
