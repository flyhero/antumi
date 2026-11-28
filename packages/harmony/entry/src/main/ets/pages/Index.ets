@Entry
@Component
struct Index {
  build() {
    Column() {
      Text('Antumi')
        .fontSize(28)
        .fontWeight(FontWeight.Bold)
      Text('HarmonyOS NEXT')
        .fontSize(16)
        .opacity(0.6)
        .margin({ top: 8 })
    }
    .width('100%')
    .height('100%')
    .justifyContent(FlexAlign.Center)
  }
}
