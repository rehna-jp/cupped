import { useState } from "react";
import { useSession } from "../state/SessionContext";
import { useToast } from "../state/ToastContext";
import { copyText, short, sol } from "../lib/format";
import { Modal } from "./Modal";

export function WalletMenu({ open, onClose }: { open: boolean; onClose: () => void }) {
  const session = useSession();
  const toast = useToast();
  const [secret, setSecret] = useState("");
  const [confirmNew, setConfirmNew] = useState(false);
  const [copied, setCopied] = useState(false);

  const balance = session.balance;
  const low = session.lowBalance;

  async function onCopy() {
    const ok = await copyText(session.address);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    } else {
      toast.error("Couldn't copy automatically — select the address and copy it manually.");
    }
  }

  function onImport() {
    const text = secret.trim();
    if (!text) return;
    try {
      session.importKey(text);
      setSecret("");
      onClose();
    } catch (e: any) {
      toast.error(e?.message ? String(e.message).slice(0, 180) : "That secret key could not be imported.");
    }
  }

  function onNew() {
    if (!confirmNew) {
      setConfirmNew(true);
      return;
    }
    session.newSession();
    setConfirmNew(false);
    onClose();
  }

  return (
    <Modal open={open} onClose={onClose} title="Session wallet" className="wallet-modal">
      <div className="wallet-banner">
        <span className="pill pill--amber">Devnet only</span>
        <p>
          A burner key generated in this browser and saved to <code>localStorage</code>. It signs
          your devnet transactions instantly — no extension pop-ups. Never put real funds here.
        </p>
      </div>

      <div className="wallet-address">
        <div className="wallet-address__meta">
          <span className="label">Address</span>
          <span className="mono wallet-address__value" data-testid="wallet-address">
            {session.address}
          </span>
        </div>
        <button className="btn btn--ghost btn--sm" onClick={onCopy}>
          {copied ? "Copied" : "Copy"}
        </button>
      </div>

      <div className="wallet-balance">
        <div>
          <span className="label">Devnet balance</span>
          <div className="wallet-balance__value" data-testid="wallet-balance">
            {balance === null ? "…" : sol(balance, 4)} <span>SOL</span>
          </div>
        </div>
        <button
          className="btn btn--primary"
          onClick={() => void session.fundWithFaucet()}
          disabled={session.funding}
          data-testid="faucet-topup"
        >
          {session.funding ? "Dispensing…" : "Top up 0.1 SOL"}
        </button>
      </div>
      <p className="fine">
        {low
          ? "Your balance is low. The faucet tops up session wallets below 0.03 SOL from a devnet dispenser."
          : "The faucet tops up session wallets below 0.03 SOL from a devnet dispenser. One request per wallet every few seconds."}
      </p>

      <div className="wallet-divider" />

      <div className="wallet-import">
        <label className="label" htmlFor="import-secret">
          Import a session key
        </label>
        <textarea
          id="import-secret"
          className="input textarea mono"
          rows={2}
          spellCheck={false}
          placeholder="Paste a 64-byte secret key (JSON array or base58)"
          value={secret}
          onChange={(e) => setSecret(e.target.value)}
        />
        <div className="row row--between">
          <span className="fine">Stays in this browser only.</span>
          <button className="btn btn--ghost btn--sm" onClick={onImport} disabled={!secret.trim()}>
            Import key
          </button>
        </div>
      </div>

      <div className="wallet-divider" />

      {confirmNew ? (
        <div className="wallet-confirm">
          <p>
            Start a fresh wallet? Any unspent devnet SOL on <span className="mono">{short(session.address)}</span>{" "}
            stays with the old key.
          </p>
          <div className="row">
            <button className="btn btn--danger btn--sm" onClick={onNew}>
              Yes, replace wallet
            </button>
            <button className="btn btn--ghost btn--sm" onClick={() => setConfirmNew(false)}>
              Keep this one
            </button>
          </div>
        </div>
      ) : (
        <div className="row row--between">
          <span className="fine">Need a second seat? Open a private window for another wallet.</span>
          <button className="btn btn--ghost btn--sm" onClick={onNew}>
            New session wallet
          </button>
        </div>
      )}
    </Modal>
  );
}
