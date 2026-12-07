import { useEffect, useRef } from 'react';

/** Native <dialog>: focus trapping, Escape to close and the backdrop come from the browser. */
export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog ref={ref} className="dialog" onClose={onClose} aria-labelledby="dialog-title">
      <h2 id="dialog-title" className="heading dialog__title">
        {title}
      </h2>
      {children}
    </dialog>
  );
}

export function ConfirmDialog(props: { title: string; body: string; confirm: string; cancel: string; onConfirm: () => void; onCancel: () => void }) {
  return (
    <Dialog title={props.title} onClose={props.onCancel}>
      <div className="dialog__body">
        <p>{props.body}</p>
        <div className="dialog__actions">
          <button className="button" onClick={props.onCancel} autoFocus>
            {props.cancel}
          </button>
          <button className="button button--danger" onClick={props.onConfirm}>
            {props.confirm}
          </button>
        </div>
      </div>
    </Dialog>
  );
}
