import re

OUTFIT = r'\b(?:dress|shirt|t-shirt|sweater|hoodie|jacket|coat|cardigan|blouse|skirt|pants|trousers|jeans|shorts|uniform|serafuku|sailor|kimono|yukata|robe|suit|vest|sleeves?|shawl|cape|cloak|stockings?|thighhighs?|pantyhose|socks?|shoes?|boots?|heels?|sandals?|gloves?|bra|underwear|panties|lingerie|bikini|swimsuit|bodysuit|leotard|corset|apron|neckerchief|cravat|neckwear|tie|pantyhoses)\b'
CHARACTER = r'\b(?:\d+girls?|\d+boys?|solo|adult|mature|female|male|woman|man|hair|bangs|braids?|pigtails?|ponytail|eyes?|eyebrows?|face|ears?|tail|horns?|skin|freckles|breasts?|body|waist|build|height)\b'
ACCESSORY = r'\b(?:choker|necklace|halo|ribbons?|bows?|hairpin|hairclip|earrings?|glasses|hat|cap|headband|bracelet|ring|accessories|jewelry|brooch)\b'


def plain(tag):
    return re.sub(r':[+-]?(?:\d*\.?\d+)\)$', '', tag.lstrip('(')).strip()


def is_outfit(tag):
    return bool(re.search(OUTFIT,plain(tag).replace('_', ' '),re.I))
