// Silence held after the narration ends, before the next scene.
export const PAD_S = 0.6;

// Scene length = max(narration + PAD_S, clip). A short clip holds its last frame; narration is
// never sped up. With no clip, a still supplies the base length.
export function sceneLengths(scenes) {
  return scenes.map(({ narrationS, clipS, stillS }) => {
    const visual = clipS ?? stillS ?? 0;
    return narrationS == null ? visual : Math.max(narrationS + PAD_S, visual);
  });
}
