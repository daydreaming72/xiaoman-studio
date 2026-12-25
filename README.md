# 小满 · 创作工作台 (Xiaoman Studio)

给 [ComfyUI](https://github.com/comfyanonymous/ComfyUI) 用的中文创作界面。用中文描述想法，本地语言模型把它整理成英文提示词，再交给 ComfyUI 出图。

*A Chinese-first studio UI for ComfyUI: describe an idea in Chinese, let a local LLM turn it into drawing tags, then generate. Runs as a custom node. Tested on Windows only.*

![界面截图](docs/screenshot.png)

## 功能

- **中文整理提示词**：用本机 Ollama 运行 `qwen3:4b-instruct`，新描述与旧标签冲突时以新描述为准
- **角色、服装、配饰分组锁定**：换衣服时不丢角色特征
- **实时中文释义**：点击中文可定位对应的英文标签
- **LoRA 管理**：搜索并下载 Civitai / Hugging Face 上的模型，自动带入触发词，提示底模是否兼容
- **显存轮换**：8 GB 显存也能让语言模型和绘图模型轮流使用
- **可恢复的删除**：图片、工作流、LoRA 和提示词方案都先进回收区
- 随时可以切回 ComfyUI 原生节点编辑器

绘图、整理和翻译都在本机进行。只有搜索、下载 LoRA 和测试平台令牌时才会联网。

## 安装

需要 Windows 和一份能正常运行的 ComfyUI（在 0.43.0 上测试），以及 [Ollama](https://ollama.com/)。

1. 把本项目放进 ComfyUI 的 `custom_nodes` 文件夹：

   ```bash
   cd ComfyUI/custom_nodes
   git clone https://github.com/daydreaming72/xiaoman-studio.git xiaoman-studio
   ```

2. 在 ComfyUI 的 Python 环境里安装依赖：

   ```bash
   python -m pip install -r xiaoman-studio/requirements.txt
   ```

3. 下载语言模型：

   ```bash
   ollama pull qwen3:4b-instruct
   ```

4. 下载翻译模型（在 ComfyUI 根目录运行）。缺少时仍可出图和整理提示词，但“中 → 英”按钮不可用，中文释义只能靠内置词库：

   ```bash
   hf download Helsinki-NLP/opus-mt-zh-en --local-dir models/translation/opus-mt-zh-en
   hf download Helsinki-NLP/opus-mt-en-zh --local-dir models/translation/opus-mt-en-zh
   ```

## 使用

启动 ComfyUI，然后打开 <http://127.0.0.1:8188/studio>。

第一次使用时，点左下角“导入工作流”，从 `example_workflows` 里选一个：

| 工作流 | 用途 | 默认底模 |
|---|---|---|
| `快速开始_文生图` | 最简单的 512×512 出图，先用它确认环境正常 | SD 1.5 |
| `文生图` | 896×1216 基础出图 | NoobAI XL |
| `文生图_高清放大` | 出图后放大 1.25 倍并重绘细节 | NoobAI XL |
| `文生图_LoRA_高清放大` | 同上，加一个 LoRA | NoobAI XL |
| `文生图_LoRA_模型放大` | 用放大模型处理后轻度重绘，更清晰；需要 `4x-UltraSharp.pth` | NoobAI XL |
| `图生图` | 按参考图重绘 | NoobAI XL |
| `图生图_LoRA_高清放大` | 参考图加 LoRA，再放大重绘 | NoobAI XL |

这些工作流的提示词都是空的，填上你自己的内容即可。导入后请在“基础模型”里换成你有的模型；带 LoRA 的工作流需要先选好 LoRA 再生成。

也可以用启动器一次启动 Ollama、ComfyUI 和工作台。请用 ComfyUI 所在环境的 Python 运行，也可以把它做成桌面快捷方式：

```bash
venv\Scripts\pythonw.exe custom_nodes\xiaoman-studio\launch.py
```

### 自备角色外观图片

五套外观的配色可以直接使用，但**本项目不附带角色图片**。想显示图片，请把自己有权使用的图片放进 `ComfyUI/input/studio-themes/`，文件名为 `closure.jpg`、`surtr.jpg`、`lemuen.jpg`、`pramanix.jpg`、`shu.jpg`。

## 数据与安全

- 设置、提示词方案、回收区和翻译缓存在 `ComfyUI/user/default/xiaoman_studio/`，不在本项目文件夹里
- 平台令牌用 Windows 当前用户加密保存，界面不会显示原文
- 接口没有登录验证，**不要把 ComfyUI 直接暴露到公网**
- “成人向自动补充”默认关闭

## 许可证与致谢

本项目以 [GPL-3.0](LICENSE) 发布。标签词库来自 [yawiii/ComfyUI-Prompt-Assistant](https://github.com/yawiii/ComfyUI-Prompt-Assistant)（GPL-3.0），详见 [NOTICE](vendor/prompt_assistant/NOTICE.md)。各模型遵循各自的许可证。

外观中提到的角色名称归其权利人所有。本项目是非官方爱好者作品，与《明日方舟》及其开发、发行方无关。
