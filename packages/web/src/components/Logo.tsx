export function LogoMark({ size = 34 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 40 40" className="logo-mark" aria-hidden="true">
      <rect x="1" y="1" width="38" height="38" rx="12" className="logo-mark__bg" />
      <path
        d="M12.4 13.6h15.2l-2 15a3.4 3.4 0 0 1-3.36 2.9h-4.48a3.4 3.4 0 0 1-3.36-2.9l-2-15Z"
        className="logo-mark__cup"
      />
      <rect x="10.4" y="10.4" width="19.2" height="3.6" rx="1.8" className="logo-mark__cup" />
      <circle cx="17.2" cy="20.6" r="1.5" className="logo-mark__pip" />
      <circle cx="22.8" cy="20.6" r="1.5" className="logo-mark__pip" />
      <circle cx="20" cy="25.8" r="1.5" className="logo-mark__pip" />
    </svg>
  );
}

export function Brand() {
  return (
    <span className="brand">
      <LogoMark size={34} />
      <span className="brand__text">
        <span className="brand__name">Cupped</span>
        <span className="brand__sub">Liar's Dice · devnet</span>
      </span>
    </span>
  );
}
