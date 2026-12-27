import { createRequire } from 'node:module';
import { address, createSolanaRpc } from '@solana/kit';
import type { ContractSnapshot } from '@sly-rentals/core';
import type { AuditEvent, RentalClosedEvent } from '@sly-rentals/core/audit';
import { NEXT_GEN_SRSLY_PROGRAM_ID } from './model.js';

const { parseAnchorEvents } = createRequire(import.meta.url)('@sly-rentals/core/audit') as typeof import('@sly-rentals/core/audit');

export interface BonusDemandContext {
  contractAddress: string;
  revision: string;
  createdAt: number;
}

export function bonusDemandContext(snapshot: ContractSnapshot): BonusDemandContext {
  const { createdAt } = snapshot.contract.data;
  const active = snapshot.activeRental?.data;
  return {
    contractAddress: snapshot.contract.address,
    // Editing the current deadline cannot change the completed periods.
    revision: `${createdAt}:${active?.borrower ?? ''}:${active?.startTime ?? ''}`,
    createdAt: Number(createdAt),
  };
}

interface DemandBid {
  at: number;
  wallet: string;
  signature: string;
}

interface DemandWindow {
  start: number;
  end: number;
  closedAt: number;
  closeSignature: string;
  wallets: number;
  bids: DemandBid[];
}

interface OutbidPeriod {
  closeSignature: string;
  count: number;
  total: number;
  maximum: number;
}

type Evidence = { event: AuditEvent; at: number };

export type BonusDemandDiagnostic = { transactionsScanned: number } & (
  | ({ status: 'verified'; outbids?: OutbidPeriod[]; historyPartial?: boolean } & DemandWindow)
  | { status: 'no-completed-period' | 'incomplete-history' | 'rpc-error' | 'state-unavailable'; detail: string }
);

/** Consume events in reverse execution order. Undefined means more history is needed. */
export function lastReservationDemand(contract: string, evidence: Iterable<{ event: AuditEvent; at: number }>): DemandWindow | null | undefined {
  let close: { event: RentalClosedEvent; at: number } | undefined;
  let revisedEnd: number | undefined;
  const bids: DemandBid[] = [];
  for (const item of evidence) {
    const event = item.event;
    if (!('contract' in event) || event.contract !== contract) continue;
    if (event.type === 'ContractCreated') return close ? undefined : null;
    if (event.type === 'ContractClosed') return undefined;
    if (!close) {
      if (event.type === 'RentalClosed') close = { event, at: item.at };
      continue;
    }
    if (event.type === 'ReservationPlaced') {
      bids.push({ at: item.at / 1_000, wallet: event.borrower, signature: event.signature });
    }
    if (event.type !== 'RentalCancelled' && event.type !== 'RentalAccepted') continue;
    if (event.rentalState !== close.event.rentalState || event.borrower !== close.event.borrower) continue;
    if (event.type === 'RentalCancelled') revisedEnd ??= Number(event.newEndTime);
    if (event.type === 'RentalAccepted') {
      const end = revisedEnd ?? Number(event.endTime);
      const start = Number(event.startTime);
      if (start >= close.at / 1_000 || (Number(event.endTime) > close.at / 1_000 && revisedEnd === undefined)) continue;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start || end > close.at / 1_000) return undefined;
      const included = bids.filter(bid => bid.at >= start && bid.at < end).reverse();
      return { start, end, closedAt: close.at / 1_000, closeSignature: close.event.signature,
        wallets: new Set(included.map(bid => bid.wallet)).size, bids: included };
    }
  }
  return undefined;
}

// Replay the verified window forward. A placement alone is not proof of an outbid.
export function periodOutbids(contract: string, window: DemandWindow, history: Evidence[]): OutbidPeriod {
  let previous: Extract<AuditEvent, { type:'ReservationPlaced' }> | undefined;
  let count = 0, total = 0n, maximum = 0n;
  for (let i = history.length - 1; i >= 0; i--) {
    const { event, at } = history[i];
    if (!('contract' in event) || event.contract !== contract || at < window.start * 1000 || at >= window.end * 1000) continue;
    if (event.type === 'ReservationPlaced') previous = event;
    if (event.type === 'ReservationForceClosed' || event.type === 'RentalCancelled' && event.rentalState === previous?.rentalState)
      previous = undefined;
    if (event.type !== 'ReservationKnockedOff') continue;
    const prior = previous;
    previous = undefined;
    if (!prior || prior.rentalState !== event.rentalState || prior.borrower !== event.displacedBorrower
      || prior.borrower === event.newBorrower || prior.bidPoints !== 0n || event.newBidPoints !== 0n
      || prior.bidAtlas <= 0n || event.newBidAtlas <= prior.bidAtlas) continue;
    const increase = event.newBidAtlas - prior.bidAtlas;
    count++;
    total += increase;
    if (increase > maximum) maximum = increase;
  }
  return { closeSignature:window.closeSignature, count, total:Number(total)/1e8, maximum:Number(maximum)/1e8 };
}

function getRpcFailureDetail(error: unknown): string {
  const { name, message } = error instanceof Error ? error : { name: '', message: '' };
  if (name === 'TimeoutError' || name === 'AbortError') return 'RPC history check timed out.';
  if (/\b429\b|rate limit/i.test(message)) return 'RPC provider rate-limited the history check.';
  return 'RPC request failed while reading transaction history.';
}

async function readLastReservationDemand(rpcUrl: string, context: BonusDemandContext, saved?: BonusDemandDiagnostic): Promise<BonusDemandDiagnostic> {
  const rpc = createSolanaRpc(rpcUrl);
  const contract = address(context.contractAddress);
  const evidence: Evidence[] = [];
  let latest: DemandWindow | undefined;
  const outbids: OutbidPeriod[] = [];
  const previous = saved?.status === 'verified' && !saved.historyPartial ? saved.outbids : undefined;
  let transactionsScanned = 0;
  const verified = (historyPartial = false): BonusDemandDiagnostic =>
    ({ status:'verified', ...latest!, outbids, historyPartial, transactionsScanned });
  const incomplete = (detail: string): BonusDemandDiagnostic => latest ? verified(true) : ({ status: 'incomplete-history', detail, transactionsScanned });
  let before: Parameters<typeof rpc.getTransaction>[0] | undefined;
  try {
    for (let page = 0; page < 6; page += 1) {
      const signatures = await rpc.getSignaturesForAddress(contract, { limit: 100, commitment: 'finalized', before }).send();
      for (const item of signatures) {
        if (item.err) continue;
        if (item.blockTime != null && Number(item.blockTime) < context.createdAt) {
          return incomplete('Reached older transactions before finding the required events for this contract.');
        }
        const tx = await rpc.getTransaction(item.signature, { encoding: 'json', commitment: 'finalized', maxSupportedTransactionVersion: 0 }).send();
        const blockTime = tx?.blockTime ?? item.blockTime;
        if (!tx?.meta || blockTime == null) return incomplete('RPC did not return a historical transaction, metadata, or timestamp.');
        if (tx.meta.err !== null) continue;
        transactionsScanned += 1;
        const logs = tx.meta.logMessages;
        if (!logs || logs.includes('Log truncated')) return incomplete('A historical transaction has missing or truncated logs.');
        const events = parseAnchorEvents(logs, NEXT_GEN_SRSLY_PROGRAM_ID, tx.slot, item.signature);
        for (const event of events.reverse()) {
          if (!('contract' in event) || event.contract !== contract) continue;
          if (event.type === 'RentalClosed' && previous) {
            // Closed windows are immutable. Reuse the overlapping part after a handover.
            if (latest && previous[0]?.closeSignature === event.signature) {
              outbids.push(...previous.slice(0, 3 - outbids.length));
              return verified();
            }
            if (!latest && saved?.status === 'verified' && saved.closeSignature === event.signature)
              return { ...saved, transactionsScanned };
          }
          evidence.push({ event, at:Number(blockTime) * 1000 });
          if (event.type === 'RentalAccepted') {
            const result = lastReservationDemand(contract, evidence);
            if (!result) continue;
            latest ??= result;
            outbids.push(periodOutbids(contract, result, evidence));
            if (outbids.length === 3) return verified();
            evidence.length = 0;
          }
          if (event.type === 'ContractCreated' || event.type === 'ContractClosed') {
            if (lastReservationDemand(contract, evidence) === null) {
              if (latest) return verified();
              return { status:'no-completed-period', detail:'History reached contract creation without a rental close.', transactionsScanned };
            }
            return incomplete('Reached a contract boundary before the rental period could be verified.');
          }
        }
      }
      if (signatures.length < 100) {
        return incomplete(evidence.some(item => item.event.type === 'RentalClosed' && item.event.contract === context.contractAddress)
          ? 'RPC history ended before the rental start and deadline could be matched.'
          : 'RPC history ended before a rental close or contract creation was found.');
      }
      before = signatures.at(-1)?.signature;
    }
    return incomplete('The required rental events are beyond the 600-signature history limit.');
  } catch (error) {
    if (latest) return verified(true);
    return { status: 'rpc-error', detail: getRpcFailureDetail(error), transactionsScanned };
  }
}

interface CachedDemand {
  revision: string;
  expiresAt: number;
  result: Promise<BonusDemandDiagnostic>;
}
const cachedDemand = new Map<string, CachedDemand>();

export function diagnoseBonusDemand(rpcUrl: string, context: BonusDemandContext, saved?: BonusDemandDiagnostic): Promise<BonusDemandDiagnostic> {
  const key = `${rpcUrl}|${context.contractAddress}`;
  const cached = cachedDemand.get(key);
  if (cached?.revision === context.revision && cached.expiresAt > Date.now()) return cached.result;
  const item = {
    revision: context.revision, expiresAt: Infinity,
    result: readLastReservationDemand(rpcUrl, context, saved).then(result => {
      if (result.status !== 'no-completed-period' && !(result.status === 'verified' && !result.historyPartial)) {
        item.expiresAt = Date.now() + (result.status === 'verified' ? 60 * 60_000 : 15_000);
      }
      return result;
    }),
  };
  cachedDemand.set(key, item);
  return item.result;
}
