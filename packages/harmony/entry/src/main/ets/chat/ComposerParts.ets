import { PALETTE_KEY, Radius, Space, currentColors } from '../common/Theme';
import { MOTION_KEY } from '../common/Motion';
import { ChatImageView } from '../common/ChatImageView';
import { ChatImage } from '../model/chat';
import { PaletteColors } from '../model/palettes';
import { Session } from '../session/session';
import { PickedPhoto, pickPhotos } from '../platform/PhotoPicker';

// What a chat's input and a group chat's are both built of: the round buttons, the pictures of the
// message being written, and sending them up.

// As many as core takes with one message.
export const MAX_IMAGES = 10;

// Each goes up as soon as it is picked. going: one more on its way (1) or one fewer (-1).
export async function sendUpPhotos(session: Session, held: number, going: (change: number) => void, added: (image: ChatImage) => void): Promise<void> {
  const room = MAX_IMAGES - held;
  if (room <= 0) return;
  const photos = await pickPhotos(room);
  photos.forEach((photo: PickedPhoto) => {
    going(1);
    session.uploadImage(photo.bytes, photo.width, photo.height).then((uploaded: ChatImage | null) => {
      going(-1);
      if (uploaded !== null) added(uploaded);
    });
  });
}

@Component
export struct RoundButton {
  @StorageProp(PALETTE_KEY) colors: PaletteColors = currentColors();
  @StorageProp(MOTION_KEY) motion: boolean = true;
  icon: Resource = $r('sys.symbol.plus');
  @Prop label: string = '';
  onTap: () => void = () => {};

  build() {
    Button({ type: ButtonType.Circle }) {
      SymbolGlyph(this.icon)
        .fontSize(20)
        .fontColor([this.colors.textMuted])
    }
    .width(36)
    .height(36)
    .backgroundColor(Color.Transparent)
    .accessibilityText(this.label)
    .clickEffect(this.motion ? { level: ClickEffectLevel.LIGHT } : null)
    .onClick(() => this.onTap())
  }
}

// Send, or stop (stops) while something runs and nothing is written.
@Component
export struct SendButton {
  @StorageProp(PALETTE_KEY) colors: PaletteColors = currentColors();
  @StorageProp(MOTION_KEY) motion: boolean = true;
  @Prop stops: boolean = false;
  @Prop ready: boolean = false;
  onSend: () => void = () => {};
  onStop: () => void = () => {};

  build() {
    if (this.stops) {
      Button({ type: ButtonType.Circle }) {
        SymbolGlyph($r('sys.symbol.square_fill'))
          .fontSize(12)
          .fontColor([this.colors.text])
      }
      .width(36)
      .height(36)
      .backgroundColor(this.colors.raised)
      .clickEffect(this.motion ? { level: ClickEffectLevel.LIGHT } : null)
      .accessibilityText($r('app.string.stop'))
      .onClick(() => this.onStop())
    } else {
      Button({ type: ButtonType.Circle }) {
        SymbolGlyph($r('sys.symbol.arrow_up'))
          .fontSize(18)
          .fontColor([this.ready ? this.colors.accentText : this.colors.text3])
          .symbolEffect(new BounceSymbolEffect(EffectScope.WHOLE, EffectDirection.UP), this.motion && this.ready ? 1 : -1)
      }
      .width(36)
      .height(36)
      .accessibilityText($r('app.string.send'))
      .clickEffect(this.motion ? { level: ClickEffectLevel.LIGHT } : null)
      .enabled(this.ready)
      .backgroundColor(this.ready ? this.colors.accent : this.colors.sunken)
      .onClick(() => this.onSend())
    }
  }
}

// The pictures of the message being written, each with a remove at its corner.
@Component
export struct PictureStrip {
  @StorageProp(PALETTE_KEY) colors: PaletteColors = currentColors();
  @Prop pictures: ChatImage[] = [];
  @Prop uploading: boolean = false;
  session: Session | null = null;
  onRemove: (id: string) => void = () => {};

  build() {
    Flex({ wrap: FlexWrap.Wrap }) {
      ForEach(this.pictures, (picture: ChatImage) => {
        Stack({ alignContent: Alignment.TopEnd }) {
          ChatImageView({ picture: picture, longSide: 56, session: this.session })
          Button({ type: ButtonType.Circle }) {
            SymbolGlyph($r('sys.symbol.xmark'))
              .fontSize(10)
              .fontColor([this.colors.bg])
          }
          .width(20)
          .height(20)
          .backgroundColor(this.colors.text)
          .accessibilityText($r('app.string.remove_image'))
          .onClick(() => this.onRemove(picture.id))
        }
        .margin({ right: Space.sm, bottom: Space.xs })
      }, (picture: ChatImage) => picture.id)
      if (this.uploading) {
        Column() {
          LoadingProgress()
            .width(24)
            .height(24)
            .color(this.colors.textMuted)
        }
        .width(56)
        .height(56)
        .justifyContent(FlexAlign.Center)
        .borderRadius(Radius.md)
        .backgroundColor(this.colors.raised)
        .accessibilityText($r('app.string.uploading'))
      }
    }
    .width('100%')
  }
}
