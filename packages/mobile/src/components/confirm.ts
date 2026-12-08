import { Alert } from 'react-native'
import { t } from '../i18n'

// A yes-or-no the screen waits on, for what the user should see before it happens.
export function askConfirm({ title, message, confirm, danger = false }: { title: string; message: string; confirm: string; danger?: boolean }): Promise<boolean> {
  return new Promise((resolve) => {
    let answered = false
    const answer = (value: boolean) => {
      if (answered) return
      answered = true
      resolve(value)
    }
    Alert.alert(title, message, [
      { text: t('cancel'), style: 'cancel', onPress: () => answer(false) },
      { text: confirm, style: danger ? 'destructive' : 'default', onPress: () => answer(true) }
    ], { cancelable: true, onDismiss: () => answer(false) })
  })
}
