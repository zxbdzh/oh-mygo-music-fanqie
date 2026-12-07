// LRC 时间轴工具：官方字幕直接转 LRC，文字版则按正文字数估算时间。

export function lrcTime(ms) {
  const total = Math.max(0, Math.round(ms));
  const minutes = Math.floor(total / 60000);
  const seconds = Math.floor((total % 60000) / 1000);
  const hundredths = Math.floor((total % 1000) / 10);
  const two = (n) => String(n).padStart(2, '0');
  return `[${two(minutes)}:${two(seconds)}.${two(hundredths)}]`;
}

// 文字版（TTS）没有官方字幕：把章节正文按字数比例铺满真实音频时长。
// 文本和顺序是准的，时间轴只是按朗读速度估算，用于歌词页滚动和高亮。
export function estimatedLRC(paragraphs, durationMs) {
  const rows = (Array.isArray(paragraphs) ? paragraphs : [])
    .map((line) => String(line).replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const total = Math.max(0, Number(durationMs) || 0);
  if (rows.length === 0 || total <= 0) return '';
  const chars = rows.reduce((n, line) => n + line.length, 0);
  if (chars <= 0) return '';
  let at = 0;
  return rows
    .map((text) => {
      const stamp = lrcTime(at);
      at += (text.length / chars) * total;
      return stamp + text;
    })
    .join('\n');
}
