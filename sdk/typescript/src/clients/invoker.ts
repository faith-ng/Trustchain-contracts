import {
  Address,
  Contract,
  Operation,
  SorobanDataBuilder,
  nativeToScVal,
  rpc as SorobanRpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from '@stellar/stellar-sdk';
import { ContractInvokeOptions } from '../types/common.types';
import { formatSorobanError } from './error-codes';

export type ScVal = xdr.ScVal;

export function address(value: string): ScVal {
  return new Address(value).toScVal();
}

export function u64(value: bigint | number): ScVal {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new RangeError(
        'u64 number input must be a safe integer; pass a bigint for values outside the safe integer range'
      );
    }
    if (value < 0) {
      throw new RangeError('u64 value must be non-negative');
    }
  } else if (typeof value === 'bigint') {
    if (value < 0n) {
      throw new RangeError('u64 value must be non-negative');
    }
  } else {
    throw new TypeError('u64 value must be a bigint or a safe integer number');
  }
  return nativeToScVal(BigInt(value), { type: 'u64' });
}

const U32_MAX = 0xffffffff;

export function u32(value: number): ScVal {
  if (!Number.isInteger(value) || value < 0 || value > U32_MAX) {
    throw new RangeError(
      `u32 value out of range: ${value} (must be an integer in [0, ${U32_MAX}])`
    );
  }
  return nativeToScVal(value, { type: 'u32' });
}

export function i128(value: bigint): ScVal {
  return nativeToScVal(value, { type: 'i128' });
}

export function bool(value: boolean): ScVal {
  return nativeToScVal(value);
}

export function symbol(value: string): ScVal {
  return xdr.ScVal.scvSymbol(value);
}

export function string(value: string): ScVal {
  return nativeToScVal(value);
}

export function bytes(value: Uint8Array): ScVal {
  return xdr.ScVal.scvBytes(Buffer.from(value));
}

export function vec(values: ScVal[]): ScVal {
  return xdr.ScVal.scvVec(values);
}

export function map(fields: Array<[string, ScVal]>): ScVal {
  return xdr.ScVal.scvMap(
    fields.map(([key, value]) =>
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val: value })
    )
  );
}

export function native(value: ScVal): unknown {
  return scValToNative(value);
}

const DEFAULT_TTL_THRESHOLD_LEDGERS = 100_000;
const DEFAULT_TTL_EXTEND_TO_LEDGERS = 518_400;

function canExtendTtl(key: xdr.LedgerKey): boolean {
  return key.type === 'contractCode' ||
    (key.type === 'contractData' && key.contractData.durability.name === 'persistent');
}

export function findExpiringPersistentKeys(
  entries: Array<{ key: xdr.LedgerKey; liveUntilLedgerSeq?: number }>,
  latestLedger: number,
  thresholdLedgers: number
): xdr.LedgerKey[] {
  return entries
    .filter(
      (entry) =>
        canExtendTtl(entry.key) &&
        entry.liveUntilLedgerSeq !== undefined &&
        entry.liveUntilLedgerSeq > latestLedger &&
        entry.liveUntilLedgerSeq - latestLedger <= thresholdLedgers
    )
    .map((entry) => entry.key);
}

function abortError(): Error {
  const error = new Error('Contract invocation was aborted');
  error.name = 'AbortError';
  return error;
}

function delay(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, milliseconds);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function awaitPollResult<T>(
  request: Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
  signal?: AbortSignal
): Promise<T> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }

    const finish = (complete: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      complete();
    };
    const timer = setTimeout(() => finish(() => reject(new Error(timeoutMessage))), timeoutMs);
    const onAbort = () => finish(() => reject(abortError()));
    signal?.addEventListener('abort', onAbort, { once: true });
    request.then(
      (result) => finish(() => resolve(result)),
      (error: unknown) => finish(() => reject(error))
    );
  });
}

type SubmissionOutcome =
  | { kind: 'pending'; hash: string }
  | { kind: 'duplicate'; hash: string }
  | { kind: 'retryable'; status: string }
  | { kind: 'error'; errorResult?: xdr.TransactionResult };

function classifySubmission(
  submitted: SorobanRpc.Api.SendTransactionResponse
): SubmissionOutcome {
  switch (submitted.status) {
    case 'PENDING':
      return { kind: 'pending', hash: submitted.hash };
    case 'DUPLICATE':
      return { kind: 'duplicate', hash: submitted.hash };
    case 'TRY_AGAIN_LATER':
      return { kind: 'retryable', status: submitted.status };
    case 'ERROR':
      return { kind: 'error', errorResult: submitted.errorResult };
    default: {
      const exhaustive: never = submitted.status;
      throw new Error(`Unhandled Soroban submission status: ${String(exhaustive)}`);
    }
  }
}

export type InvocationIntent = 'read' | 'write';

export interface SimulationResult {
  simulated: true;
  submitted: false;
  value: unknown;
}

export function isSimulationResult(value: unknown): value is SimulationResult {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { simulated?: unknown }).simulated === true &&
    (value as { submitted?: unknown }).submitted === false
  );
}

export class ContractInvoker {
  private readonly contract: Contract;
  private readonly defaults: ContractInvokeOptions;

  constructor(contractId: string, defaults: ContractInvokeOptions = {}) {
    this.contract = new Contract(contractId);
    this.defaults = defaults;
  }

  async call(
    functionName: string,
    args: ScVal[],
    options: ContractInvokeOptions = {}
  ): Promise<unknown> {
    return this.invoke('write', functionName, args, options);
  }

  async read(
    functionName: string,
    args: ScVal[],
    options: ContractInvokeOptions = {}
  ): Promise<unknown> {
    return this.invoke('read', functionName, args, options);
  }

  private async invoke(
    intent: InvocationIntent,
    functionName: string,
    args: ScVal[],
    options: ContractInvokeOptions = {}
  ): Promise<unknown> {
    const config = { ...this.defaults, ...options };
    const server = this.server(config);
    const accountId = this.require(config.sourceAccount, 'sourceAccount');
    const networkPassphrase = this.require(config.networkPassphrase, 'networkPassphrase');
    const buildTransaction = async () => {
      const account = await server.getAccount(accountId);
      return new TransactionBuilder(account, {
        fee: config.fee ?? '100000',
        networkPassphrase,
      })
        .setTimeout(config.timeoutSeconds ?? 30)
        .addOperation(this.contract.call(functionName, ...args))
        .build();
    };
    let transaction = await buildTransaction();
    let simulation = await server.simulateTransaction(transaction);
    if (SorobanRpc.Api.isSimulationError(simulation)) {
      throw new Error(formatSorobanError('Soroban simulation failed', simulation.error));
    }
    if (intent === 'read') {
      return simulation.result?.retval ? native(simulation.result.retval) : undefined;
    }
    if (!config.signer) {
      throw new Error(
        formatSorobanError(
          'Missing signer',
          'a signer is required to submit a transaction; configure config.signer or use read() to simulate'
        )
      );
    }

    const expiringKeys = await this.expiringFootprintKeys(
      server,
      simulation.transactionData,
      config
    );
    if (expiringKeys.length > 0) {
      await this.extendFootprintTtl(
        server,
        accountId,
        networkPassphrase,
        simulation.transactionData,
        expiringKeys,
        config
      );
      transaction = await buildTransaction();
      simulation = await server.simulateTransaction(transaction);
      if (SorobanRpc.Api.isSimulationError(simulation)) {
        throw new Error(formatSorobanError('Soroban simulation failed', simulation.error));
      }
    }

    const prepared = SorobanRpc.assembleTransaction(transaction, simulation).build();
    prepared.sign(config.signer);
    const submitted = await server.sendTransaction(prepared);
    const outcome = classifySubmission(submitted);
    switch (outcome.kind) {
      case 'pending':
      case 'duplicate':
        return this.waitForResult(server, outcome.hash, config);
      case 'retryable':
        throw new Error(
          formatSorobanError(
            'Soroban submission failed',
            `transaction was not accepted (${outcome.status}); retry the submission`
          )
        );
      case 'error':
        throw new Error(
          formatSorobanError(
            'Soroban submission failed',
            outcome.errorResult ? String(outcome.errorResult) : 'transaction rejected'
          )
        );
    }
  }

  async simulate(
    functionName: string,
    args: ScVal[],
    options: ContractInvokeOptions = {}
  ): Promise<SimulationResult> {
    const value = await this.invoke('read', functionName, args, options);
    return { simulated: true, submitted: false, value };
  }

  private server(config: ContractInvokeOptions): SorobanRpc.Server {
    return new SorobanRpc.Server(this.require(config.rpcUrl, 'rpcUrl'));
  }

  private require<T>(value: T | undefined, name: string): T {
    if (value === undefined) {
      throw new Error(`Missing required option: ${name}`);
    }
    return value;
  }

  private async expiringFootprintKeys(
    server: SorobanRpc.Server,
    transactionData: SorobanRpc.Api.SimulateTransactionSuccessResponse['transactionData'],
    config: ContractInvokeOptions
  ): Promise<xdr.LedgerKey[]> {
    const threshold = config.ttlThresholdLedgers ?? DEFAULT_TTL_THRESHOLD_LEDGERS;
    const latestLedger = (await server.getLatestLedger()).sequence;
    const entries = transactionData.build().resources().footprint().readOnly().map((key) => ({
      key,
      liveUntilLedgerSeq: undefined,
    }));
    return findExpiringPersistentKeys(entries, latestLedger, threshold);
  }

  private async extendFootprintTtl(
    server: SorobanRpc.Server,
    accountId: string,
    networkPassphrase: string,
    transactionData: SorobanRpc.Api.SimulateTransactionSuccessResponse['transactionData'],
    keys: xdr.LedgerKey[],
    config: ContractInvokeOptions
  ): Promise<void> {
    const extendTo = config.ttlExtendToLedgers ?? DEFAULT_TTL_EXTEND_TO_LEDGERS;
    const account = await server.getAccount(accountId);
    const transaction = new TransactionBuilder(account, {
      fee: config.fee ?? '100000',
      networkPassphrase,
    })
      .setTimeout(config.timeoutSeconds ?? 30)
      .addOperation(Operation.extendFootprintTtl({ extendTo }))
      .setSorobanData(new SorobanDataBuilder(transactionData).build())
      .build();
    const simulation = await server.simulateTransaction(transaction);
    if (SorobanRpc.Api.isSimulationError(simulation)) {
      throw new Error(formatSorobanError('TTL extension simulation failed', simulation.error));
    }
    const prepared = SorobanRpc.assembleTransaction(transaction, simulation).build();
    if (config.signer) {
      prepared.sign(config.signer);
    }
    const submitted = await server.sendTransaction(prepared);
    const outcome = classifySubmission(submitted);
    if (outcome.kind === 'pending' || outcome.kind === 'duplicate') {
      await this.waitForResult(server, outcome.hash, config);
    }
  }

  private async waitForResult(
    server: SorobanRpc.Server,
    hash: string,
    config: ContractInvokeOptions
  ): Promise<unknown> {
    const timeoutMs = (config.timeoutSeconds ?? 30) * 1000;
    const result = await awaitPollResult(
      server.getTransaction(hash),
      timeoutMs,
      `Timed out waiting for transaction ${hash}`,
      config.signal
    );
    if (result.status === SorobanRpc.Api.GetTransactionStatus.SUCCESS) {
      return result.returnValue ? native(result.returnValue) : undefined;
    }
    throw new Error(formatSorobanError('Soroban transaction failed', hash));
  }
}
