// LRC 时间轴工具：官方字幕直接转 LRC，文字版则按正文字数估算时间。

export function lrcTime(ms) {
  const total = Math.max(0, Math.round(ms));
  const minutes = Math.floor(total / 60000);
  const seconds = Math.floor((total % 60000) / 1000);
  const hundredths = Math.floor((total % 1000) / 10);
  const two = (n) => String(n).padStart(2, '0');
  return `[${two(minutes)}:${two(seconds)}.${two(hundredths)}]`;
}

// 标点停顿折算成「字数」：逗号类停约 1.5 个字，句末约 2.5 个，引号空格略占时间。
// TTS 读对白时停顿比旁白多，只按字数平均会让这些行整体跑快。
function lineWeight(text) {
  let weight = 0;
  for (const ch of text) {
    if (/[，,、；;：:]/.test(ch)) weight += 1.5;
    else if (/[。！？!?]/.test(ch)) weight += 2.5;
    else if (/[…—]/.test(ch)) weight += 1;
    else if (/[“”‘’"'「」『』（）()《》\s]/.test(ch)) weight += 0.3;
    else weight += 1;
  }
  return weight;
}

// 按 timepoint 的段落坐标切正文：start_para/off 到 end_para/off，
// 允许跨段（音频拍点偶尔会跨过段尾）。
function paragraphSlice(paragraphs, tp) {
  const start = Number(tp.start_para);
  const end = Number(tp.end_para);
  if (!(start >= 0 && start < paragraphs.length) || !(end >= 0 && end < paragraphs.length)) return '';
  const startOff = Number(tp.start_para_off) || 0;
  const endOff = Number(tp.end_para_off) || 0;
  if (start === end) return String(paragraphs[start] || '').slice(startOff, endOff || undefined);
  const parts = [String(paragraphs[start] || '').slice(startOff)];
  for (let i = start + 1; i < end; i++) parts.push(String(paragraphs[i] || ''));
  parts.push(String(paragraphs[end] || '').slice(0, endOff));
  return parts.join('');
}

// 官方 timepoint 直接给出「音频毫秒 → 正文段落偏移」，按它切句即可和播放对齐；
// 标题条目的段落号是 10000，跳过。
export function timePointLRC(points, paragraphs) {
  const rows = [];
  for (const tp of Array.isArray(points) ? points : []) {
    if (!tp || tp.is_title) continue;
    const text = paragraphSlice(Array.isArray(paragraphs) ? paragraphs : [], tp)
      .replace(/\s+/g, ' ')
      .trim();
    if (text) rows.push(lrcTime(Number(tp.start_time) || 0) + text);
  }
  return rows.join('\n');
}

// 文字版（TTS）没有官方字幕：把章节正文按朗读权重铺满真实音频时长。
// 文本和顺序是准的，时间轴只是按字数和标点停顿估算，用于歌词页滚动和高亮。
export function estimatedLRC(paragraphs, durationMs) {
  const rows = (Array.isArray(paragraphs) ? paragraphs : [])
    .map((line) => String(line).replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const total = Math.max(0, Number(durationMs) || 0);
  if (rows.length === 0 || total <= 0) return '';
  const weights = rows.map(lineWeight);
  const sum = weights.reduce((n, weight) => n + weight, 0);
  if (!(sum > 0)) return '';
  let at = 0;
  return rows
    .map((text, i) => {
      const stamp = lrcTime(at);
      at += (weights[i] / sum) * total;
      return stamp + text;
    })
    .join('\n');
}
