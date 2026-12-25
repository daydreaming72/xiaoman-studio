POSITIVE=[
 {'id':'subject','name':'主体描述','description':'Relevant subject details; never invent extra people or change the requested subject.'},
 {'id':'appearance','name':'外貌 / 体型','description':'Non-conflicting appearance and body details; preserve all locked character traits.'},
 {'id':'outfit','name':'服装 / 鞋袜','description':'Garments and footwear only when unlocked; do not combine replacement clothes with old clothes.'},
 {'id':'accessories','name':'配饰','description':'Non-conflicting jewelry and accessories; preserve locked accessories.'},
 {'id':'action','name':'动作 / 姿态','description':'Compatible pose and action refinements.'},
 {'id':'scene','name':'场景 / 背景','description':'Compatible setting and background details.'},
 {'id':'style','name':'画风 / 材质','description':'Compatible visual style and surface treatment; preserve selected style tags.'},
 {'id':'lighting','name':'光线 / 色彩','description':'Compatible lighting and color treatment.'},
 {'id':'composition','name':'构图 / 镜头','description':'Compatible framing, viewpoint and camera composition.'},
]
NEGATIVE=[
 {'id':'quality','name':'画质修正','tags':['worst quality','low quality','lowres','blurry','jpeg artifacts']},
 {'id':'anatomy','name':'人体结构 / 手臂','tags':['bad anatomy','bad proportions','deformed','extra arms','extra limbs','missing limbs','fused limbs']},
 {'id':'hands','name':'手部 / 手指','tags':['bad hands','malformed hands','extra hands','extra fingers','missing fingers','fused fingers']},
 {'id':'feet','name':'脚部 / 腿部','tags':['bad feet','malformed feet','extra legs','fused legs']},
 {'id':'framing','name':'构图 / 裁切','tags':['out of frame','cropped head','cropped hands','cropped feet']},
 {'id':'text','name':'文字 / 水印','tags':['text','watermark','signature']},
]
ADULT={'id':'adult','name':'限制级 / 成人向自动补充','description':'Optional mature adult-oriented visual refinements for clearly adult subjects only. Never infer adulthood for an unknown or ambiguous-age character. Do not add extra people or contradict locked traits.'}
DEFAULTS={'enabled':True,'adult_additions':False,'positive':[],'negative':['quality','anatomy','hands','feet'],'explicit_exclusions':True}

def normalize(data):
    if data is None:return {'enabled':False,'adult_additions':False,'positive':[],'negative':[],'explicit_exclusions':True}
    if not isinstance(data,dict):raise ValueError('生成规则格式无效。')
    result={'enabled':data.get('enabled',True) is not False,'adult_additions':data.get('adult_additions') is True,'explicit_exclusions':data.get('explicit_exclusions',True) is not False}
    for kind,options in [('positive',POSITIVE),('negative',NEGATIVE)]:
        selected=data.get(kind,DEFAULTS[kind])
        if not isinstance(selected,list) or not all(isinstance(value,str) for value in selected):raise ValueError('生成类别格式无效。')
        result[kind]=[item['id'] for item in options if item['id'] in selected] if result['enabled'] else []
    return result

def negative_tags(rules):return [tag for group in NEGATIVE if group['id'] in rules['negative'] for tag in group['tags']]
def catalog():return {'positive':POSITIVE,'negative':NEGATIVE,'defaults':DEFAULTS,'adult':ADULT}
