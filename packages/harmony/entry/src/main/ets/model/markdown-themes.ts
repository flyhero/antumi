// The Markdown themes replies are drawn in, as the desktop offers them (its markdown-themes.ts):
// each changes only colours and decoration, never the font or spacing (the reading settings own
// those). Default draws as the palette does; the others bring their own accent, and the three
// bright ones a second colour for subheadings, quotes and inline code.

export const MARKDOWN_THEMES: string[] = ['default', 'newsprint', 'quiet', 'sunset', 'ocean', 'neon']

export function markdownThemeOf(saved: string | null): string {
  return saved !== null && MARKDOWN_THEMES.indexOf(saved) >= 0 ? saved : 'default'
}

// A theme's colours for one mode, '' where the theme keeps the palette's.
export interface MarkdownColors {
  accent: string
  secondary: string
  // The text on a heading drawn on the accent (sunset's first heading).
  onAccent: string
}

export function markdownColors(theme: string, dark: boolean): MarkdownColors {
  const pick = (light: string, darkColor: string): string => dark ? darkColor : light
  if (theme === 'newsprint') return { accent: pick('#FF8B4B31', '#FFE2A17E'), secondary: '', onAccent: '' }
  if (theme === 'quiet') return { accent: pick('#FF6850A1', '#FFB8A0E6'), secondary: '', onAccent: '' }
  if (theme === 'sunset') return { accent: pick('#FFB5362D', '#FFFF9275'), secondary: pick('#FF923951', '#FFFFD174'), onAccent: pick('#FFFFF4E8', '#FF291827') }
  if (theme === 'ocean') return { accent: pick('#FF006A80', '#FF4DE0D3'), secondary: pick('#FF9C4C13', '#FFFFC578'), onAccent: '' }
  if (theme === 'neon') return { accent: pick('#FFA32180', '#FFFF81D5'), secondary: pick('#FF4C42C9', '#FF65EDE0'), onAccent: '' }
  return { accent: '', secondary: '', onAccent: '' }
}

// The bright themes colour headings, bold text, list markers and table headers, and set quotes and
// code on a tint of the accent; the quieter ones only change the accent and a detail or two.
export function brightMarkdownTheme(theme: string): boolean {
  return theme === 'sunset' || theme === 'ocean' || theme === 'neon'
}

// The sample the settings preview draws, the desktop's own.
export const MARKDOWN_SAMPLE = `# 让文字安静下来

Good design makes room for words. 好的排版，让阅读自然发生。

## 留白，也是一种表达

一段文字，一点呼吸的空间。用 **清晰的层次** 组织想法，把 *重要的细节* 留给读者。

> 写下值得记住的事，让想法慢慢生长。

### 从一个小想法开始

- 记录灵感与笔记
- 用 \`Markdown\` 整理思路

| 细节 | 感受 |
| --- | --- |
| 字体与行距 | 从容易读 |
| 标题与留白 | 层次分明 |`
