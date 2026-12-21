import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Keypair } from "@solana/web3.js";
import { fetchSolBalance, resetTeeClient } from "../lib/chain";
import {
  importSessionKeypair,
  loadOrCreateSessionKeypair,
  replaceSessionKeypair,
} from "../lib/session";
import { useToast } from "./ToastContext";

const LOW_BALANCE_LAMPORTS = 30_000_000; // 0.03 SOL

interface SessionApi {
  ready: boolean;
  keypair: Keypair;
  address: string;
  balance: number | null;
  balanceLoading: boolean;
  funding: boolean;
  lowBalance: boolean;
  refreshBalance: () => Promise<number | null>;
  fundWithFaucet: (opts?: { silent?: boolean }) => Promise<number | null>;
  ensureFunded: () => Promise<boolean>;
  importKey: (secret: string) => void;
  newSession: () => void;
}

const SessionContext = createContext<SessionApi | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const toast = useToast();
  const [keypair, setKeypair] = useState<Keypair>(() => loadOrCreateSessionKeypair());
  const [balance, setBalance] = useState<number | null>(null);
  const [balanceLoading, setBalanceLoading] = useState(false);
  const [funding, setFunding] = useState(false);
  const keypairRef = useRef(keypair);
  keypairRef.current = keypair;

  const refreshBalance = useCallback(async (): Promise<number | null> => {
    setBalanceLoading(true);
    try {
      const bal = await fetchSolBalance(keypairRef.current.publicKey);
      setBalance(bal);
      return bal;
    } catch {
      return null;
    } finally {
      setBalanceLoading(false);
    }
  }, []);

  const fundWithFaucet = useCallback(
    async (opts?: { silent?: boolean }): Promise<number | null> => {
      setFunding(true);
      try {
        const res = await fetch("/api/faucet", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ pubkey: keypairRef.current.publicKey.toBase58() }),
        });
        const json: any = await res.json().catch(() => ({}));
        if (!res.ok || !json.ok) {
          throw new Error(json.error ?? `faucet failed (${res.status})`);
        }
        const bal = await refreshBalance();
        if (!opts?.silent) {
          if (json.funded) toast.success("Devnet SOL deposited to your session wallet.");
          else toast.info("Your session wallet already has devnet SOL.");
        }
        return bal;
      } catch (e: any) {
        if (!opts?.silent) toast.error(e?.message ?? "Faucet is unavailable right now.");
        return null;
      } finally {
        setFunding(false);
      }
    },
    [refreshBalance, toast],
  );

  const ensureFunded = useCallback(async (): Promise<boolean> => {
    const current = balance ?? (await refreshBalance());
    if (current !== null && current >= LOW_BALANCE_LAMPORTS) return true;
    const after = await fundWithFaucet({ silent: true });
    if (after !== null && after >= LOW_BALANCE_LAMPORTS) return true;
    // One more attempt in case the faucet had a transient issue.
    const retry = await fundWithFaucet({ silent: false });
    return retry !== null && retry >= LOW_BALANCE_LAMPORTS;
  }, [balance, refreshBalance, fundWithFaucet]);

  const swapKeypair = useCallback(
    (next: Keypair) => {
      resetTeeClient(keypairRef.current);
      replaceSessionKeypair(next);
      setKeypair(next);
      setBalance(null);
      void refreshBalance();
    },
    [refreshBalance],
  );

  const importKey = useCallback(
    (secret: string) => {
      const kp = importSessionKeypair(secret);
      swapKeypair(kp);
      toast.success("Session key imported.");
    },
    [swapKeypair, toast],
  );

  const newSession = useCallback(() => {
    swapKeypair(Keypair.generate());
    toast.info("Started a fresh devnet session wallet.");
  }, [swapKeypair, toast]);

  useEffect(() => {
    void refreshBalance();
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void refreshBalance();
    }, 6000);
    const onChanged = () => {
      setKeypair(loadOrCreateSessionKeypair());
      setBalance(null);
      void refreshBalance();
    };
    window.addEventListener("cupped:session-changed", onChanged);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("cupped:session-changed", onChanged);
    };
  }, [refreshBalance]);

  const api = useMemo<SessionApi>(
    () => ({
      ready: true,
      keypair,
      address: keypair.publicKey.toBase58(),
      balance,
      balanceLoading,
      funding,
      lowBalance: balance !== null && balance < LOW_BALANCE_LAMPORTS,
      refreshBalance,
      fundWithFaucet,
      ensureFunded,
      importKey,
      newSession,
    }),
    [keypair, balance, balanceLoading, funding, refreshBalance, fundWithFaucet, ensureFunded, importKey, newSession],
  );

  return <SessionContext.Provider value={api}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionApi {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error("useSession must be used inside SessionProvider");
  return ctx;
}
