export function Alert({ severity = 'success', children, onClose }) {
  return (
    <div
      className={`alert alert--${severity}`}
      role="alert"
      aria-live="polite"
      aria-atomic="true"
    >
      {severity === 'success' && (
        <svg
          className="alert-icon"
          width="20"
          height="20"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <polyline points="20 6 9 17 4 12" />
        </svg>
      )}
      <span className="alert-message">{children}</span>
      {onClose && (
        <button
          type="button"
          className="alert-close"
          aria-label="Cerrar notificación"
          onClick={onClose}
        >
          <svg
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="m6 6 12 12M18 6 6 18" />
          </svg>
        </button>
      )}
    </div>
  );
}
