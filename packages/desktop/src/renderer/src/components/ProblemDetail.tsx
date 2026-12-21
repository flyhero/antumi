import { useEffect, useId, useRef, useState } from 'react'
import { t } from '../i18n'
import { useOccludesBrowser } from '../browser-occlusion'
import { CopyButton } from './CopyButton'

// A failure whose full text (a command, an exit code, what it printed) is too long to sit inline:
// a link that opens it in a dialog, with a button to copy it into a report.
export function ProblemDetail({ summary, detail, label = t('ProblemDetail.view') }: { summary: string; detail: string; label?: string }) {
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" className="link-button problem-detail-link" aria-haspopup="dialog" onClick={() => setOpen(true)}>{label}</button>
    {open && <ProblemDetailDialog text={`${summary}\n\n${detail}`} close={() => setOpen(false)} />}
  </>
}

function ProblemDetailDialog({ text, close }: { text: string; close: () => void }) {
  useOccludesBrowser()
  const dialog = useRef<HTMLDialogElement>(null)
  const title = useId()
  useEffect(() => { dialog.current?.showModal() }, [])
  return <dialog ref={dialog} className="modal branch-dialog problem-detail-dialog" aria-labelledby={title} onCancel={(event) => { event.preventDefault(); close() }}>
    <div className="modal-body">
      <h2 id={title}>{t('ProblemDetail.title')}</h2>
      <pre className="git-problem-output">{text}</pre>
      <div className="branch-commit-buttons">
        <CopyButton text={text} label={t('CopyButton.copy')}>{t('CopyButton.copy')}</CopyButton>
        <button className="button" onClick={close}>{t('BackdropPicker.close')}</button>
      </div>
    </div>
  </dialog>
}
