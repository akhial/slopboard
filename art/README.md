# Pit Pass

Open [Pit-Pass.blend](Pit-Pass.blend) in Blender 5.3. Render scene **01 / Pit Pass** with F12 to see the final composite. The Rendering workspace includes a packed still. The camera's background images contain the original illustration and card screenshot for alignment.

The loop runs from frame 1 through 100 at 25 fps. Frame 101 repeats the first pose and stays out of the export.

- **01 / Pit Pass** contains the helmet, studio lighting and tunnel. The moving tunnel is hidden in the viewport. Toggle its eye in the Outliner to inspect the overhead lights and wall panels. Cycles sees them in glossy reflections.
- **02 / Chequer** uses eight animated shape keys for the travelling folds. Its checker and weave follow the cloth UVs.
- **03 / Grease Pencil** has three editable layers. Each drawing holds for five frames.

The app overlays live text and handles playback. The first frame doubles as the reduced-motion poster.

## Rendering

From the repository root, render edits to the saved file into a temporary directory.

```sh
blender -b art/Pit-Pass.blend -o "$PWD/.tmp/pit-pass/frames/pass-" -a
```

To rebuild from the Python sources instead, run the following command. The scripts use Blender's bundled Python and NumPy. Omit `--metal` for CPU rendering.

```sh
blender -b --factory-startup --python-exit-code 1 -P art/pit-pass/build.py -- \
  --metal --save .tmp/pit-pass/rebuilt.blend --frames .tmp/pit-pass/frames
```

## Web assets

With FFmpeg and ImageMagick installed, encode the rendered frames and refresh the poster.

```sh
ffmpeg -framerate 25 -start_number 1 -i .tmp/pit-pass/frames/pass-%04d.png \
  -frames:v 100 -an -vf 'scale=w=1200:h=-2:flags=lanczos:out_color_matrix=bt709:out_range=tv,format=yuv420p' \
  -c:v libx264 -preset slow -crf 19 -g 100 -colorspace bt709 -color_primaries bt709 \
  -color_trc iec61966-2-1 -movflags +faststart src/web/paddock.mp4
magick .tmp/pit-pass/frames/pass-0001.png -alpha off -strip -quality 91 \
  -define webp:method=6 src/web/paddock.webp
```
