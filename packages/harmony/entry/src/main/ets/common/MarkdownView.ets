import { common } from '@kit.AbilityKit';
import { MeasureOptions, MeasureUtils } from '@kit.ArkUI';
import { Block, ListItem, Run, parseMarkdown, plainText } from '../model/markdown';
import { TABLE_CELL_PADDING, fitColumns } from '../model/table-columns';
import { PALETTE_KEY, Radius, Space, currentColors } from './Theme';
import { PaletteColors } from '../model/palettes';

// A short fingerprint of what a block or row shows, for its key: a list item is drawn again only
// when its key changes, and the same length is not the same text.
function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

function blockText(block: Block): string {
  const items = block.items.map((item: ListItem) => `${item.marker}${item.depth}${plainText(item.runs)}`).join('\n');
  const rows = block.rows.map((row: Run[][]) => row.map(plainText).join('|')).join('\n');
  const children = block.children.map((child: Block) => plainText(child.runs)).join('\n');
  const styles = block.runs.map((run: Run) => `${run.bold ? 1 : 0}${run.italic ? 1 : 0}${run.strike ? 1 : 0}${run.code ? 1 : 0}${run.link ?? ''}`).join('');
  return `${block.kind}${block.level}${plainText(block.runs)}${styles}${block.code}${block.language}${items}${rows}${block.aligns.join(',')}${children}`;
}

// Parsed replies, kept by their text: a streaming reply re-parses only as it grows.
const parsed: Map<string, Block[]> = new Map<string, Block[]>();

function blocksOf(text: string): Block[] {
  const known = parsed.get(text);
  if (known !== undefined) return known;
  const made = parseMarkdown(text);
  if (parsed.size > 300) parsed.clear();
  parsed.set(text, made);
  return made;
}

const TABLE_FONT = 14;
// A column never squeezed below this, nor grown past it when the table is laid out unmeasured.
const TABLE_WRAP_MIN = 72;
const TABLE_CAP = 260;

function cellAlign(align: string): TextAlign {
  return align === 'center' ? TextAlign.Center : align === 'right' ? TextAlign.End : TextAlign.Start;
}

// An agent's reply drawn as native text: each block a Text, each styled run a Span, so it selects
// and copies as text and a screen reader reads it in order.
@Component
export struct MarkdownView {
  @StorageProp(PALETTE_KEY) colors: PaletteColors = currentColors();
  @Prop text: string;
  @Prop muted: boolean = false;
  // The reply's width, for fitting its tables' columns; 0 until laid out.
  @State shownWidth: number = 0;
  private columns: Map<string, number[]> = new Map<string, number[]>();

  // Each column's width, every row alike: its widest cell on one line, fitted to the reply's width.
  private columnWidths(block: Block): number[] {
    const key = `${this.shownWidth}:${fingerprint(blockText(block))}`;
    const known = this.columns.get(key);
    if (known !== undefined) return known;
    const context = this.getUIContext();
    const measure: MeasureUtils = context.getMeasureUtils();
    const header = block.rows.length > 0 ? block.rows[0] : [];
    const natural: number[] = header.map((_: Run[], column: number) => {
      let widest = 0;
      block.rows.forEach((row: Run[][], rowIndex: number) => {
        if (column >= row.length) return;
        // A cell is one line of the table: its runs side by side, each in the font it is drawn in.
        let px = 0;
        for (const each of row[column]) {
          if (each.text.length === 0) continue;
          const options: MeasureOptions = {
            textContent: each.text,
            fontSize: each.code ? TABLE_FONT - 1.5 : TABLE_FONT,
            fontWeight: rowIndex === 0 || each.bold ? FontWeight.Bold : FontWeight.Normal
          };
          if (each.code) options.fontFamily = 'monospace';
          px += measure.measureText(options);
        }
        widest = Math.max(widest, context.px2vp(px));
      });
      // Two more for rounding, so a cell that fits is not wrapped by a fraction.
      return Math.ceil(widest) + TABLE_CELL_PADDING * 2 + 2;
    });
    const made = fitColumns(natural, this.shownWidth, TABLE_WRAP_MIN, TABLE_CAP);
    if (this.columns.size > 100) this.columns.clear();
    this.columns.set(key, made);
    return made;
  }

  private openLink(link: string): void {
    const context = this.getUIContext().getHostContext() as common.UIAbilityContext;
    context.openLink(link).catch((error: Error) => console.error(`[antumi] open link failed: ${error.message}`));
  }

  @Builder
  Runs(runs: Run[], size: number, weight: FontWeight) {
    ForEach(runs, (each: Run) => {
      if (each.code) {
        Span(each.text)
          .fontFamily('monospace')
          .fontSize(size - 1.5)
          .fontColor(this.muted ? this.colors.textMuted : this.colors.text)
          .textBackgroundStyle({ color: this.colors.codeBg, radius: 4 })
      } else if (each.link !== null) {
        Span(each.text)
          .fontSize(size)
          .fontColor(this.colors.accent)
          .fontWeight(each.bold ? FontWeight.Bold : weight)
          .decoration({ type: TextDecorationType.Underline, color: this.colors.accent })
          .onClick(() => this.openLink(each.link!))
      } else {
        Span(each.text)
          .fontSize(size)
          .fontColor(this.muted ? this.colors.textMuted : this.colors.text)
          .fontWeight(each.bold ? FontWeight.Bold : weight)
          .fontStyle(each.italic ? FontStyle.Italic : FontStyle.Normal)
          .decoration({ type: each.strike ? TextDecorationType.LineThrough : TextDecorationType.None })
      }
    }, (each: Run, index: number) => `${index}:${each.text.length}:${each.bold}${each.italic}${each.code}${each.link ?? ''}`)
  }

  @Builder
  Paragraph(runs: Run[], size: number, weight: FontWeight) {
    Text() {
      this.Runs(runs, size, weight)
    }
    .lineHeight(size * 1.55)
    .copyOption(CopyOptions.LocalDevice)
    .width('100%')
  }

  @Builder
  ListView(block: Block) {
    Column({ space: Space.xs }) {
      ForEach(block.items, (item: ListItem) => {
        Row({ space: Space.sm }) {
          Text(item.marker)
            .fontSize(16)
            .lineHeight(25)
            .fontColor(this.colors.text3)
            .constraintSize({ minWidth: 18 })
          Text() {
            this.Runs(item.runs, 16, FontWeight.Normal)
          }
          .lineHeight(25)
          .copyOption(CopyOptions.LocalDevice)
          .layoutWeight(1)
        }
        .alignItems(VerticalAlign.Top)
        .padding({ left: item.depth * 18 })
        .width('100%')
      }, (item: ListItem, index: number) => `${index}:${item.marker}:${item.depth}:${fingerprint(plainText(item.runs))}`)
    }
    .width('100%')
  }

  @Builder
  TableView(block: Block) {
    Scroll() {
      Column() {
        ForEach(block.rows, (row: Run[][], rowIndex: number) => {
          Row() {
            ForEach(row, (cell: Run[], column: number) => {
              Text() {
                this.Runs(cell, TABLE_FONT, rowIndex === 0 ? FontWeight.Bold : FontWeight.Normal)
              }
              .lineHeight(20)
              .width(this.columnWidths(block)[column] ?? TABLE_WRAP_MIN)
              .textAlign(cellAlign(block.aligns[column] ?? ''))
              .copyOption(CopyOptions.LocalDevice)
              .padding({ left: TABLE_CELL_PADDING, right: TABLE_CELL_PADDING, top: 6, bottom: 6 })
            }, (cell: Run[], column: number) => `${this.shownWidth}:${rowIndex}:${column}:${fingerprint(plainText(cell))}`)
          }
          // A cell shorter than one that wrapped starts at the top, as on the Android app.
          .alignItems(VerticalAlign.Top)
          .backgroundColor(rowIndex === 0 ? this.colors.codeBg : Color.Transparent)
          .border({ width: { top: rowIndex === 0 ? 0 : 0.5 }, color: this.colors.border })
        }, (row: Run[][], index: number) => `${this.shownWidth}:${index}:${fingerprint(row.map(plainText).join('|'))}`)
      }
      .alignItems(HorizontalAlign.Start)
      .border({ width: 0.5, color: this.colors.border, radius: Radius.sm })
      .clip(true)
    }
    .scrollable(ScrollDirection.Horizontal)
    .scrollBar(BarState.Off)
    .align(Alignment.Start)
    .width('100%')
  }

  @Builder
  BlockView(block: Block) {
    if (block.kind === 'heading') {
      this.Paragraph(block.runs, block.level <= 1 ? 22 : block.level === 2 ? 19 : 17, FontWeight.Bold)
    } else if (block.kind === 'code') {
      Column({ space: Space.xs }) {
        if (block.language.length > 0) {
          Text(block.language.toUpperCase())
            .fontSize(11)
            .fontWeight(FontWeight.Medium)
            .fontColor(this.colors.text3)
        }
        Scroll() {
          Text(block.code)
            .fontFamily('monospace')
            .fontSize(13)
            .lineHeight(20)
            .fontColor(this.colors.text)
            .copyOption(CopyOptions.LocalDevice)
        }
        .scrollable(ScrollDirection.Horizontal)
        .scrollBar(BarState.Off)
        .align(Alignment.Start)
        .width('100%')
      }
      .alignItems(HorizontalAlign.Start)
      .width('100%')
      .padding(Space.md)
      .borderRadius(Radius.md)
      .backgroundColor(this.colors.codeBg)
    } else if (block.kind === 'quote') {
      Column({ space: Space.sm }) {
        ForEach(block.children, (child: Block) => {
          Text() {
            this.Runs(child.kind === 'code' ? [] : child.runs, 16, FontWeight.Normal)
          }
          .lineHeight(25)
          .fontColor(this.colors.textMuted)
          .width('100%')
        }, (child: Block, index: number) => `${index}:${fingerprint(blockText(child))}`)
      }
      .padding({ left: Space.md })
      .border({ width: { left: 3 }, color: this.colors.border })
      .width('100%')
    } else if (block.kind === 'list') {
      this.ListView(block)
    } else if (block.kind === 'table') {
      this.TableView(block)
    } else if (block.kind === 'rule') {
      Divider()
        .color(this.colors.border)
        .margin({ top: Space.xs, bottom: Space.xs })
    } else {
      this.Paragraph(block.runs, 16, FontWeight.Normal)
    }
  }

  build() {
    Column({ space: Space.md }) {
      ForEach(blocksOf(this.text), (block: Block) => {
        this.BlockView(block)
      }, (block: Block, index: number) => `${index}:${fingerprint(blockText(block))}`)
    }
    .alignItems(HorizontalAlign.Start)
    .width('100%')
    .onAreaChange((_: Area, area: Area) => {
      const width = Math.floor(Number(area.width));
      if (width > 0 && width !== this.shownWidth) this.shownWidth = width;
    })
  }
}
