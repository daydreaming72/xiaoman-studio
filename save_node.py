from comfy_api.latest import ComfyExtension, io
from nodes import SaveImage

from .storage import output_directory


class StudioSaveImage(io.ComfyNode):
    @classmethod
    def define_schema(cls):
        return io.Schema(
            node_id='ChineseStudioSaveImage',
            display_name='工作台保存图片',
            category='image',
            is_output_node=True,
            inputs=[io.Image.Input('images'), io.String.Input('filename_prefix', default='studio_creation'), io.String.Input('directory_id', default='default')],
            outputs=[io.Image.Output('images')],
            hidden=[io.Hidden.prompt, io.Hidden.extra_pnginfo],
        )

    @classmethod
    def execute(cls, images, filename_prefix, directory_id):
        directory = output_directory(directory_id)
        directory.mkdir(parents=True, exist_ok=True)
        saver = SaveImage()
        saver.output_dir = str(directory)
        result = saver.save_images(images, filename_prefix, cls.hidden.prompt, cls.hidden.extra_pnginfo)
        saved = [{**item, 'directory_id': directory_id} for item in result['ui']['images']]
        return io.NodeOutput(images, ui={'studio_images': saved})


class StudioExtension(ComfyExtension):
    async def get_node_list(self):
        return [StudioSaveImage]


async def comfy_entrypoint():
    return StudioExtension()
