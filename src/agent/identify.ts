import type { BackOffice } from "../domain/backoffice.ts";
import { phoneKey } from "../db/store.ts";
import type { CallContext } from "./roles.ts";

/** Caller ID -> role. The tradie's own mobile gets the back-office agent. */
export function identifyCaller(from: string, bo: BackOffice): Omit<CallContext, "channel"> {
  if (phoneKey(from) && phoneKey(from) === phoneKey(bo.b.tradiePhone)) {
    return { role: "tradie", callerPhone: from, customer: null };
  }
  const customer = bo.store.findCustomerByPhone(from);
  if (customer && bo.store.quotesForCustomer(customer.id).some((q) => q.status !== "draft")) {
    return { role: "customer", callerPhone: from, customer };
  }
  return { role: "new_caller", callerPhone: from, customer };
}

/**
 * STIR/SHAKEN: Twilio passes `StirVerstat` on inbound calls. With A-level
 * attestation verified, the caller ID is very unlikely to be spoofed, so the
 * optional tradie PIN can be skipped.
 */
export function strongCallerId(stirVerstat: string | undefined): boolean {
  return /^TN-Validation-Passed-A/.test(stirVerstat ?? "");
}
