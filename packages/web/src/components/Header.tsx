import { useState } from "react";
import { Link, NavLink } from "react-router-dom";
import { useSession } from "../state/SessionContext";
import { cx, short, sol } from "../lib/format";
import { Brand } from "./Logo";
import { WalletMenu } from "./WalletMenu";

export function Header() {
  const session = useSession();
  const [menuOpen, setMenuOpen] = useState(false);
  const bal = session.balance;

  return (
    <>
      <header className="site-header">
        <div className="site-header__inner">
          <Link to="/" className="site-header__brand" aria-label="Cupped home">
            <Brand />
          </Link>
          <nav className="site-nav" aria-label="Primary">
            <NavLink to="/" end className={({ isActive }) => cx("site-nav__link", isActive && "is-active")}>
              Play
            </NavLink>
            <NavLink to="/lobby" className={({ isActive }) => cx("site-nav__link", isActive && "is-active")}>
              Lobby
            </NavLink>
            <NavLink to="/packs" className={({ isActive }) => cx("site-nav__link", isActive && "is-active")}>
              Packs
            </NavLink>
            <NavLink to="/collection" className={({ isActive }) => cx("site-nav__link", isActive && "is-active")}>
              Collection
            </NavLink>
            <NavLink to="/market" className={({ isActive }) => cx("site-nav__link", isActive && "is-active")}>
              Market
            </NavLink>
            <NavLink to="/fairness" className={({ isActive }) => cx("site-nav__link", isActive && "is-active")}>
              Fairness
            </NavLink>
          </nav>
          <div className="site-header__right">
            <span className="network-pill" title="Cupped runs on Solana devnet only">
              <span className="dot dot--live" /> Devnet
            </span>
            <button
              className={cx("wallet-chip", session.lowBalance && "wallet-chip--low")}
              onClick={() => setMenuOpen(true)}
              data-testid="wallet-chip"
              aria-label="Open session wallet"
            >
              <span className="wallet-chip__ident">
                <span className="wallet-chip__label">Session</span>
                <span className="wallet-chip__addr mono">{short(session.address, 4)}</span>
              </span>
              <span className="wallet-chip__bal mono">
                {bal === null ? "…" : `${sol(bal, 3)} SOL`}
              </span>
            </button>
          </div>
        </div>
      </header>
      <WalletMenu open={menuOpen} onClose={() => setMenuOpen(false)} />
    </>
  );
}
