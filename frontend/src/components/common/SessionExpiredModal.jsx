import { useEffect, useRef } from 'react';

export default function SessionExpiredModal({ onDismiss }) {
  const dialogRef = useRef(null);

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog.showModal();
    return () => {
      if (dialog.open) dialog.close();
      document.getElementById('email')?.focus({ preventScroll: true });
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className="modal modal-sm session-expired-dialog"
      aria-labelledby="session-expired-title"
      aria-describedby="session-expired-message"
      onCancel={(event) => {
        event.preventDefault();
        onDismiss();
      }}
    >
      <div className="modal-header">
        <h2 id="session-expired-title">Automatically signed out</h2>
      </div>
      <div className="modal-body">
        <p id="session-expired-message">
          You have been automatically signed out due to inactivity. Please sign in again.
        </p>
      </div>
      <div className="modal-footer">
        <button type="button" className="btn btn-primary" onClick={onDismiss} autoFocus>
          OK
        </button>
      </div>
    </dialog>
  );
}
