export function Icon({
  name,
  size = 20,
}: {
  name:
    | "video"
    | "upload"
    | "arrow"
    | "search"
    | "close"
    | "play"
    | "trash"
    | "refresh"
    | "key"
    | "check";
  size?: number;
}) {
  const paths = {
    video: (
      <>
        <rect x="3" y="5" width="14" height="14" rx="2" />
        <path d="m17 9 4-2v10l-4-2M8 9l5 3-5 3z" />
      </>
    ),
    upload: (
      <>
        <path d="M12 16V3m-5 5 5-5 5 5M4 16v5h16v-5" />
      </>
    ),
    arrow: <path d="M4 12h16m-6-6 6 6-6 6" />,
    search: (
      <>
        <circle cx="10.5" cy="10.5" r="6.5" />
        <path d="m16 16 5 5" />
      </>
    ),
    close: <path d="m6 6 12 12M6 18 18 6" />,
    play: <path d="m8 4 13 8-13 8z" />,
    trash: (
      <>
        <path d="M4 7h16M9 7V3h6v4M7 7l1 14h8l1-14M10 11v6m4-6v6" />
      </>
    ),
    refresh: (
      <>
        <path d="M20 7V3l-4 4M4 17v4l4-4" />
        <path d="M20 7A9 9 0 0 0 4 8m0 9a9 9 0 0 0 16-1" />
      </>
    ),
    key: (
      <>
        <circle cx="8" cy="9" r="5" />
        <path d="m12 13 9 9m-4-4 3-3m-6 0 3-3" />
      </>
    ),
    check: <path d="m4 12 5 5L20 6" />,
  };
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {paths[name]}
    </svg>
  );
}
