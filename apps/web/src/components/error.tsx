export function ErrorState({
  title = 'Something went wrong',
  message,
  onRetry,
}: {
  title?: string;
  message?: string;
  onRetry?: () => void;
}) {
  return (
    <div className="flex flex-col items-center justify-center gap-3 py-10 text-center">
      <div className="text-sm font-medium text-red-600">{title}</div>
      {message && <div className="max-w-sm text-xs text-gray-500">{message}</div>}
      {onRetry && (
        <button onClick={onRetry} className="rounded-lg border px-3 py-1.5 text-sm hover:bg-gray-50">
          Try again
        </button>
      )}
    </div>
  );
}
