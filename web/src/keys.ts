import { useEffect, useRef, useState } from "react";
import { api } from "./api";

export function keyProblem(origin: string) {
  if (!origin) return "Security keys and passkeys require HTTPS or http://localhost. Ask your operator to check FAILSAFE_URL.";
  if (origin !== location.origin) return `Open ${origin} to use security keys and passkeys.`;
  if (!window.PublicKeyCredential?.parseCreationOptionsFromJSON || !PublicKeyCredential.parseRequestOptionsFromJSON)
    return "Update your browser to use security keys and passkeys.";
}

// Keep credentials and challenge options out of the query cache. Only a
// browser prompt in progress can be cancelled, never an accepted change.
export function useKeyPrompt() {
  const current = useRef<AbortController | null>(null);
  const [active, setActive] = useState(false);
  const cancel = () => current.current?.abort();
  useEffect(() => () => current.current?.abort(), []);
  const prompt = async (purpose: "register" | "second" | "login", passkey = false) => {
    const controller = new AbortController();
    const signal = controller.signal;
    current.current = controller;
    setActive(true);
    try {
      let credential: Credential | null;
      if (purpose === "register") {
        const options = await api<{ publicKey: PublicKeyCredentialCreationOptionsJSON }>("/keys/start", { method: "POST", body: { passkey }, signal });
        const publicKey = PublicKeyCredential.parseCreationOptionsFromJSON(options.publicKey);
        credential = await navigator.credentials.create({ publicKey, signal });
      } else {
        const path = purpose === "second" ? "/login/key" : "/passkey/start";
        const options = await api<{ publicKey: PublicKeyCredentialRequestOptionsJSON }>(path, { method: "POST", body: {}, signal });
        const publicKey = PublicKeyCredential.parseRequestOptionsFromJSON(options.publicKey);
        credential = await navigator.credentials.get({ publicKey, signal });
      }
      if (!(credential instanceof PublicKeyCredential)) throw new Error("No key selected. Try again.");
      return credential.toJSON();
    } catch (error) {
      if (signal.aborted || (error instanceof DOMException && error.name === "NotAllowedError"))
        throw new Error("Key prompt cancelled or timed out. Try again or choose another method.");
      if (error instanceof DOMException) throw new Error("Could not use this key. Check the address and try another device.");
      throw error;
    } finally {
      current.current = null;
      setActive(false);
    }
  };
  return { active, prompt, cancel };
}
