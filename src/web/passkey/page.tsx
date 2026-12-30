import React from "react";
import PasskeyApp from "./PasskeyApp.client";
import { loadStore } from "../../lib/stores/webauthn-store";
import { getRpConfig } from "../../lib/web/auth";

export interface PasskeyPageProps {
  initial?: boolean;
}

export default function PasskeyPage(props: PasskeyPageProps) {
  const initial = !!props?.initial;
  return <PasskeyApp initial={initial} />;
}

export async function loadData(args?: { request?: Request }) {
  const store = await loadStore();
  const { rpID } = getRpConfig(args?.request);
  const hasCredentials = !!(store && (store.credentials || []).some((c: any) => c.rpId === rpID || (!c.rpId && rpID === "localhost")));
  return { initial: hasCredentials };
}