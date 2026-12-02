'use strict';

const banking = require('../services/banking.service');
const funded = require('../services/fundedOperations.service');
const cash = require('../services/cashDrawer.service');
const { randomUUID } = require('node:crypto');
const { resolveTransactionBranch } = require('../services/transactionBranch.service');
const { withoutReadView, readScope } = require('../services/branchView.service');
const { hasModuleForUser, hasPermission } = require('../services/moduleAccess.service');
const { selectCurrencyAccount, withOpenCashDrawers } = require('../services/currencyFundsSelection.service');
const { currencyLabel } = require('../../config/currencies');
const { bankingRequestModel, branchModel } = require('../models');
const { models: fundedModels } = require('../funded/models');
const { accountModel } = require('./models');
const { id, key, fail } = require('./validation');

const paymentChannels = { cash: 'Cash', bank: 'Bank settlement', wallet: 'Mobile money' };

async function operatingContext(conn, tenant, actor, session = null) {
  const current = await funded.context(conn, tenant, withoutReadView(actor), 'banking', 'banking.requests.create', session);
  if (!banking.operator(current.actor) || !hasPermission(current.actor, 'treasury.view') ||
      !hasPermission(current.actor, 'accounts.view') || !hasModuleForUser(current.tenant, current.actor, 'accounts')) {
    throw fail('Customer Accounts and Banking deposit access are required', 403);
  }
  const Branch = {
    findOne: query => branchModel(conn).findOne(query).session(session),
    find: query => branchModel(conn).find(query).session(session)
  };
  const branch = await resolveTransactionBranch(conn, current.actor, {}, { Branch });
  return { ...current, branch };
}

async function paymentAccounts(conn, current, currency, session = null) {
  const accounts = await funded.availableAccounts(conn, current.tenant, current.actor, current.branch._id, 'banking', { currency, session });
  return withOpenCashDrawers(conn, current.actor, current.branch._id,
    accounts.filter(account => Object.hasOwn(paymentChannels, account.kind)), session);
}

function depositFundsChoice(accounts, currency, actorId) {
  const { status, account } = selectCurrencyAccount(accounts, { currency, actorId, kinds: ['cash', 'wallet', 'bank'] });
  if (account) return { account };
  const label = currencyLabel(currency);
  return { issue: status === 'ambiguous'
    ? `Set one default ${label} receiving account in Money Accounts.`
    : `Open Cash Day for a ${label} cash drawer or set up a ready ${label} account in Money Accounts.` };
}

async function options(conn, tenant, actor, account) {
  if (account.status !== 'active' || account.customer?.status !== 'active') return null;
  try {
    const current = await operatingContext(conn, tenant, actor);
    if (String(account.branchId) !== String(current.branch._id)) return null;
    return depositFundsChoice(await paymentAccounts(conn, current, account.currency), account.currency, current.actor.id);
  } catch (error) {
    if ([403, 409].includes(error.status)) return null;
    throw error;
  }
}

async function request(conn, tenant, actor, accountId, input = {}) {
  const customerAccountId = id(accountId);
  const requestedAccount = input.cashAccountId ? id(input.cashAccountId) : null;
  const expectedAccount = input.expectedCurrencyAccountId !== undefined ? id(input.expectedCurrencyAccountId) : null;
  if (requestedAccount && expectedAccount && requestedAccount !== expectedAccount) {
    throw fail('The account for this currency changed. Refresh before recording the deposit.', 409);
  }
  const idempotencyKey = key(input.idempotencyKey).toLowerCase();
  await funded.prepareIndexes(conn);
  const session = await conn.startSession();
  const submit = () => session.withTransaction(async () => {
    const current = await operatingContext(conn, tenant, actor, session);
    const ownerPosts = current.actor.role === 'Tenant Owner';
    if (input.confirmActualMoney !== 'yes') {
      throw fail('Confirm that the actual money and supporting evidence have been checked');
    }
    const account = await accountModel(conn).findOne({ _id: customerAccountId, branchId: current.branch._id }).session(session).lean();
    if (!account) throw fail('Choose a customer account in your operating branch', 404);

    const prior = await fundedModels(conn).execution.findOne({ idempotencyKey }).session(session).lean();
    let paymentChannel, cashAccountId;
    if (prior) {
      if (String(prior.createdBy) !== current.actor.id || prior.sourceType !== 'banking' ||
          prior.sourceSnapshot.kind !== 'deposit_request' || prior.sourceSnapshot.customerAccountId !== customerAccountId) {
        throw fail('Deposit reference already used', 409);
      }
      paymentChannel = prior.sourceSnapshot.paymentChannel;
      cashAccountId = requestedAccount || expectedAccount || id(prior.accounts.cashAccountId);
    } else {
      if (account.status !== 'active') throw fail('This customer account must be active to receive a deposit', 409);
      const available = await paymentAccounts(conn, current, account.currency, session);
      const funds = requestedAccount && !expectedAccount
        ? { account: available.find(candidate => String(candidate._id) === requestedAccount) }
        : depositFundsChoice(available, account.currency, current.actor.id);
      const receivedIn = funds.account;
      if (!receivedIn) throw fail(funds.issue || 'Choose a verified funds account in this currency. Cash requires an open cash day.', 409);
      cashAccountId = id(receivedIn._id);
      if (expectedAccount && expectedAccount !== cashAccountId) {
        throw fail('The account for this currency changed. Refresh before recording the deposit.', 409);
      }
      if (receivedIn.kind === 'cash') {
        // Serialize with day closing and link a valid legacy unbound shift.
        await cash.bindFundAccount(conn, session, receivedIn, receivedIn.bookBalanceMinor);
      }
      paymentChannel = paymentChannels[receivedIn.kind];
    }

    const { order } = await banking.createRequest(conn, current.tenant, current.actor, {
      kind: 'deposit_request', sourceId: 'account:' + customerAccountId, currency: account.currency,
      amount: input.amount, note: input.note, paymentChannel, idempotencyKey,
      pricingMode: input.pricingMode, pricingPolicy: input.pricingPolicy
    }, { session, directDeposit: true });
    const result = await funded.request(conn, current.tenant, current.actor, 'banking', order._id, {
      cashAccountId, idempotencyKey, evidenceReference: input.evidenceReference, note: input.note
    }, { session });
    if (result.execution.status !== 'pending_review') return result;
    if (ownerPosts) {
      return funded.resolveByOwner(conn, current.tenant, current.actor, result.execution._id, {
        decision: 'approve', confirmActualMoney: input.confirmActualMoney, note: input.note
      }, { session });
    }
    return funded.finalizeCashier(conn, current.tenant, current.actor, result.execution._id,
      { confirmFinalMovement: input.confirmActualMoney }, { session, customerDeposit: true });
  });
  try {
    try {
      return await submit();
    } catch (error) {
      if (error.code !== 11000) throw error;
      // A competing request may have committed this exact reference.
      try { return await submit(); }
      catch (retryError) {
        if (retryError.code === 11000) throw fail('Deposit reference already used', 409);
        throw retryError;
      }
    }
  } finally {
    await session.endSession();
  }
}

async function pendingForOwner(conn, tenant, actor, { branchId, accountId, customerAccountId } = {}) {
  if (actor?.role !== 'Tenant Owner') return [];
  let current;
  try { current = await funded.context(conn, tenant, actor, 'banking', 'banking.review'); }
  catch (error) { if (error.status === 403) return []; throw error; }
  if (!hasModuleForUser(current.tenant, current.actor, 'accounts') || !hasPermission(current.actor, 'accounts.view')) return [];
  const filter = { sourceType: 'banking', action: 'banking', status: 'pending_review', ...readScope(current.actor) };
  if (branchId) {
    if (filter.branchId && String(filter.branchId) !== String(branchId)) return [];
    filter.branchId = id(branchId);
  }
  if (accountId) filter['accounts.cashAccountId'] = id(accountId);
  if (customerAccountId) filter['sourceSnapshot.customerAccountId'] = id(customerAccountId);
  const pending = await fundedModels(conn).execution.find(filter)
    .select('sourceId sourceReference sourceSnapshot evidenceReference note branchId').sort({ createdAt: 1 }).limit(30).lean();
  if (!pending.length) return [];
  const sources = await bankingRequestModel(conn).find({ _id: { $in: pending.map(row => row.sourceId) } })
    .select('branchId source.customerName source.last4 destination.customerName destination.last4 directDeposit expiresAt status').lean();
  const byId = new Map(sources.map(source => [String(source._id), source]));
  return pending.flatMap(row => {
    const source = byId.get(String(row.sourceId));
    if (!source || String(source.branchId) !== String(row.branchId)) return [];
    const canPost = ['requested', 'approved_pending_bank'].includes(source.status) &&
      (source.directDeposit === true || source.expiresAt > new Date());
    return [{ ...row, customerName: source.source.customerName, last4: source.source.last4, destination: source.destination, canPost }];
  });
}

async function treasuryForm(conn, tenant, actor, receiver) {
  if (actor?.role !== 'Tenant Owner' || !receiver) return null;
  try {
    const current = await operatingContext(conn, tenant, actor);
    if (String(current.branch._id) !== String(receiver.branchId)) return null;
    const available = await paymentAccounts(conn, current, receiver.currency);
    if (!available.some(account => String(account._id) === String(receiver._id))) return null;
    const choices = await require('./bankingBridge').choices(conn, current.tenant, current.actor, {
      branchId: String(current.branch._id), currency: receiver.currency
    });
    const pricingContext = await require('../pricing/presentation').context(conn, current.tenant, current.branch, 'banking');
    return {
      cashAccountId: String(receiver._id), currency: receiver.currency, branchId: String(current.branch._id),
      choices, pricingContext, idempotencyKey: randomUUID()
    };
  } catch (error) {
    if ([403, 409].includes(error.status)) return null;
    throw error;
  }
}

module.exports = { options, request, pendingForOwner, treasuryForm };
