// The two icons the interface uses, drawn in the text color. Text always
// comes with them: an icon is never the only signal.

export function CheckIcon() {
  return (
    <svg class="icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <path d="M3 8.5l3.2 3.2L13 4.5" />
    </svg>
  );
}

export function AlertIcon() {
  return (
    <svg class="icon" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="6.25" />
      <path d="M8 4.8v3.7M8 11.2v.1" />
    </svg>
  );
}
