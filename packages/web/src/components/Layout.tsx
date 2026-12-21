import { Outlet, Link } from "react-router-dom";
import { Header } from "./Header";
import { PROGRAM_ID } from "@cupped/sdk";

export function Layout() {
  return (
    <div className="app-shell">
      <div className="app-glow app-glow--one" aria-hidden="true" />
      <div className="app-glow app-glow--two" aria-hidden="true" />
      <Header />
      <main className="site-main">
        <Outlet />
      </main>
      <footer className="site-footer">
        <div className="site-footer__inner">
          <span>
            Cupped · Liar's Dice on Solana devnet · hands live in a MagicBlock Private ER (TEE)
          </span>
          <span className="site-footer__links">
            <a
              href={`https://explorer.solana.com/address/${PROGRAM_ID.toBase58()}?cluster=devnet`}
              target="_blank"
              rel="noreferrer"
              className="mono"
            >
              program {PROGRAM_ID.toBase58().slice(0, 4)}…{PROGRAM_ID.toBase58().slice(-4)} ↗
            </a>
            <Link to="/lobby">Lobby</Link>
          </span>
        </div>
      </footer>
    </div>
  );
}
