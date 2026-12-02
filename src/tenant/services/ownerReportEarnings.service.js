'use strict';

const { Types } = require('mongoose');
const { currencyCodes } = require('../../config/currencies');
const { ledgerAccountModel, ledgerJournalModel, ledgerPostingModel, mobileTransactionModel } = require('../models');
const { models: fundsModels } = require('../treasury/models');
const { models: fundedModels } = require('../funded/models');
const { records: mobileFx } = require('../schemas/MomoFxSettlement');
const { model: bankingFx } = require('../schemas/BankingInternalFx.schema');

const modules = Object.freeze(['mobile_money', 'money_transfer', 'banking', 'forex', 'expenses', 'loans', 'airtime']);

function summarize(groups, fxResults, includeLinked) {
  const byModule = new Map();
  const byCurrency = new Map();
  for (const { _id, amountMinor } of groups) {
    const { moduleKey, currency, category, side } = _id;
    const normalSide = category === 'income' ? 'credit' : 'debit';
    const minor = BigInt(String(amountMinor)) * (side === normalSide ? 1n : -1n);
    const moduleCurrency = `${moduleKey}:${currency}`;
    if (!byModule.has(moduleCurrency)) {
      byModule.set(moduleCurrency, { moduleKey, currency, income: 0n, expense: 0n });
    }
    if (!byCurrency.has(currency)) {
      byCurrency.set(currency, { currency, income: 0n, expense: 0n });
    }
    byModule.get(moduleCurrency)[category] += minor;
    byCurrency.get(currency)[category] += minor;
  }
  const addFxResult = (map, key, row, count, unmeasured) => {
    const entry = map.get(key) ?? row;
    if (unmeasured) entry.unmeasuredFxCount = (entry.unmeasuredFxCount ?? 0) + count;
    else if (entry.income === undefined) Object.assign(entry, { income: 0n, expense: 0n });
    map.set(key, entry);
  };
  let unmeasuredFxCount = 0;
  for (const { _id: { moduleKey, currency, unmeasured }, count } of fxResults) {
    if (unmeasured) unmeasuredFxCount += count;
    addFxResult(byCurrency, currency, { currency }, count, unmeasured);
    const moduleKeys = includeLinked && moduleKey !== 'forex' ? [moduleKey, 'forex'] : [moduleKey];
    for (const key of moduleKeys)
      addFxResult(byModule, `${key}:${currency}`, { moduleKey: key, currency }, count, unmeasured);
  }
  const rows = map => [...map.values()].map(({ income, expense, ...row }) => ({
    ...row,
    incomeMinor: income === undefined ? null : String(income),
    expenseMinor: expense === undefined ? null : String(expense),
    netMinor: income === undefined ? null : String(income - expense)
  }));
  return { byModule: rows(byModule), byCurrency: rows(byCurrency), ...(unmeasuredFxCount ? { unmeasuredFxCount } : {}) };
}

async function fxCoverage(conn, Execution, tenantId, branchFilter, dateRange, sourceModules) {
  const includes = key => !sourceModules || sourceModules.includes(key);
  const queries = [];
  const add = (Model, match, moduleKey, currency, { stages = [], unmeasured = { $literal: true } } = {}) => {
    queries.push(Model.aggregate([
      { $match: { ...branchFilter, ...match } },
      ...stages,
      { $project: { moduleKey, currency, unmeasured } },
      { $match: { currency: { $in: currencyCodes } } },
      { $group: { _id: { moduleKey: '$moduleKey', currency: '$currency', unmeasured: '$unmeasured' }, count: { $sum: 1 } } }
    ]).option({ maxTimeMS: 10000 }));
  };
  const executions = [];
  if (includes('forex')) executions.push({
    sourceType: 'forex', action: 'forex', 'sourceSnapshot.originRecordId': null,
    'sourceSnapshot.operation': 'sell', $or: [
      { 'sourceSnapshot.acquisitionCost': null },
      { 'sourceSnapshot.acquisitionCost.amountMinor': { $type: 'string' }, $expr: {
        $eq: ['$sourceSnapshot.acquisitionCost.amountMinor', '$sourceSnapshot.targetMinor']
      } }
    ]
  });
  if (includes('money_transfer')) executions.push({
    sourceType: 'money_transfer', action: 'transfer_payout', 'payoutFx.targetCurrency': { $in: currencyCodes }
  });
  if (executions.length) add(Execution, {
    status: 'posted_manual', reviewedAt: dateRange, 'journalIds.0': { $exists: true }, $or: executions
  }, '$sourceType', { $ifNull: ['$payoutFx.targetCurrency', '$sourceSnapshot.toCurrency'] },
  { unmeasured: { $eq: [{ $ifNull: ['$sourceSnapshot.acquisitionCost', null] }, null] } });
  if (includes('mobile_money')) add(mobileFx(conn), {
    tenantId, settledAt: dateRange, fxProfitState: 'unmeasured_cost_basis'
  }, { $literal: 'mobile_money' }, '$cashCurrency', { stages: [
    { $lookup: {
      from: mobileTransactionModel(conn).collection.name,
      localField: 'mobileMoneyRecordId', foreignField: '_id',
      pipeline: [
        { $match: { $or: [{ status: 'voided_internal' }, { correctionState: 'voided' }] } },
        { $project: { _id: 1 } }
      ],
      as: 'voidedTransaction'
    } },
    { $match: { 'voidedTransaction.0': { $exists: false } } }
  ] });
  if (includes('banking')) add(bankingFx(conn), {
    tenantId, postedAt: dateRange, state: 'posted_internal'
  }, { $literal: 'banking' }, '$destinationCurrency');
  return (await Promise.all(queries)).flat();
}

async function earnings(conn, tenant, scope, dateRange, { sourceModules } = {}) {
  const Account = ledgerAccountModel(conn);
  const Posting = ledgerPostingModel(conn);
  const Journal = ledgerJournalModel(conn);
  const { batch: Batch } = fundsModels(conn);
  const { execution: Execution } = fundedModels(conn);
  const tenantId = new Types.ObjectId(String(tenant._id));
  const branchFilter = scope.branchId ? { branchId: new Types.ObjectId(String(scope.branchId)) } : {};
  const coverage = fxCoverage(conn, Execution, tenantId, branchFilter, dateRange, sourceModules).catch(error => {
    console.warn(JSON.stringify({
      event: 'reports.fx_coverage_unavailable', code: String(error.code || error.name || 'UNKNOWN').slice(0, 80)
    }));
    return null;
  });

  // The posting date records when the earnings entered the ledger, including
  // reversals. Starting at income and expense accounts avoids reading every
  // cash, float, capital or stock movement in the selected period.
  const [groups, fxResults] = await Promise.all([Account.aggregate([
    { $match: { ...branchFilter, category: { $in: ['income', 'expense'] }, currency: { $in: currencyCodes } } },
    { $lookup: {
      from: Posting.collection.name,
      let: { branchId: '$branchId', accountId: '$_id', currency: '$currency' },
      pipeline: [
        { $match: { createdAt: dateRange, $expr: { $and: [
          { $eq: ['$branchId', '$$branchId'] },
          { $eq: ['$accountId', '$$accountId'] },
          { $eq: ['$currency', '$$currency'] }
        ] } } },
        { $project: { _id: 0, journalId: 1, side: 1, amountMinor: 1 } }
      ],
      as: 'posting'
    } },
    { $unwind: '$posting' },
    { $group: {
      _id: {
        journalId: '$posting.journalId', branchId: '$branchId', currency: '$currency',
        category: '$category', side: '$posting.side'
      },
      amountMinor: { $sum: '$posting.amountMinor' }
    } },
    { $lookup: { from: Journal.collection.name, localField: '_id.journalId', foreignField: '_id', as: 'journal' } },
    { $unwind: '$journal' },
    { $match: { $expr: { $and: [
      { $eq: ['$journal.branchId', '$_id.branchId'] },
      { $eq: ['$journal.currency', '$_id.currency'] }
    ] } } },
    { $lookup: {
      from: Journal.collection.name, localField: 'journal.reverses', foreignField: '_id',
      let: { branchId: '$_id.branchId', currency: '$_id.currency' },
      pipeline: [{ $match: { $expr: { $and: [
        { $eq: ['$branchId', '$$branchId'] },
        { $eq: ['$currency', '$$currency'] }
      ] } } }],
      as: 'originalJournal'
    } },
    { $set: { source: { $cond: [
      { $eq: ['$journal.sourceType', 'reversal'] }, { $first: '$originalJournal' }, '$journal'
    ] } } },
    // Operational journals carry their Treasury batch ID in TRS:<id>:<currency>.
    // Verify the reverse link before attributing anything. Opening controls and
    // interbranch clearing journals use other references and have no P&L lines.
    { $set: { batchId: { $cond: [
      { $and: [
        { $eq: ['$source.sourceType', 'treasury'] },
        { $regexMatch: { input: { $ifNull: ['$source.sourceRef', ''] }, regex: /^TRS:[a-f0-9]{24}:[A-Z]{3}$/ } }
      ] },
      { $toObjectId: { $substrBytes: ['$source.sourceRef', 4, 24] } },
      null
    ] } } },
    { $lookup: {
      from: Batch.collection.name, localField: 'batchId', foreignField: '_id',
      let: { branchId: '$_id.branchId', journalId: '$source._id' },
      pipeline: [{ $match: { tenantId, $expr: { $and: [
        { $eq: ['$branchId', '$$branchId'] },
        { $in: ['$$journalId', { $ifNull: ['$journalIds', []] }] }
      ] } } }],
      as: 'batch'
    } },
    { $set: { batch: { $first: '$batch' } } },
    { $lookup: {
      from: Batch.collection.name, localField: 'batch.reversesBatchId', foreignField: '_id',
      let: { branchId: '$_id.branchId' },
      pipeline: [{ $match: { tenantId, $expr: { $eq: ['$branchId', '$$branchId'] } } }],
      as: 'originalBatch'
    } },
    { $set: { source: { $cond: [
      { $eq: ['$source.sourceType', 'treasury'] },
      { $cond: [{ $ifNull: ['$batch.reversesBatchId', false] }, { $first: '$originalBatch' }, '$batch'] },
      '$source'
    ] } } },
    { $set: {
      sourceRef: { $ifNull: ['$source.sourceRef', ''] },
      treasuryForex: { $and: [
        { $eq: ['$journal.sourceType', 'treasury'] },
        { $eq: ['$source.sourceType', 'forex'] }
      ] }
    } },
    // Native Forex trades use the same FUNDED:<id> convention, so the
    // execution must confirm a cross-currency remittance payout.
    { $set: { executionId: { $cond: [
      { $and: ['$treasuryForex', { $regexMatch: { input: '$sourceRef', regex: /^FUNDED:[a-f0-9]{24}$/ } }] },
      { $toObjectId: { $substrBytes: ['$sourceRef', 7, 24] } },
      null
    ] } } },
    { $lookup: {
      from: Execution.collection.name, localField: 'executionId', foreignField: '_id',
      let: { branchId: '$_id.branchId', batchJournalIds: '$source.journalIds' },
      pipeline: [{ $match: {
        sourceType: 'money_transfer', action: 'transfer_payout', status: 'posted_manual',
        'payoutFx.targetCurrency': { $exists: true },
        $expr: { $and: [
          { $eq: ['$branchId', '$$branchId'] },
          { $gt: [{ $size: { $setIntersection: [
            { $ifNull: ['$journalIds', []] }, { $ifNull: ['$$batchJournalIds', []] }
          ] } }, 0] }
        ] }
      } }],
      as: 'remittance'
    } },
    { $set: { moduleKey: { $switch: {
      branches: [
        { case: { $and: ['$treasuryForex', { $regexMatch: { input: '$sourceRef', regex: /^(MFX:|MM-VOID:)/ } }] }, then: 'mobile_money' },
        { case: { $and: ['$treasuryForex', { $regexMatch: { input: '$sourceRef', regex: /^BANKFX:/ } }] }, then: 'banking' },
        { case: { $gt: [{ $size: '$remittance' }, 0] }, then: 'money_transfer' },
        { case: { $in: [{ $ifNull: ['$source.sourceType', ''] }, modules] }, then: '$source.sourceType' }
      ],
      default: 'unattributed'
    } } } },
    ...(sourceModules ? [{ $match: { moduleKey: { $in: sourceModules } } }] : []),
    { $group: {
      _id: { moduleKey: '$moduleKey', currency: '$_id.currency', category: '$_id.category', side: '$_id.side' },
      amountMinor: { $sum: '$amountMinor' }
    } },
    { $sort: { '_id.currency': 1, '_id.moduleKey': 1 } }
  ]).option({ allowDiskUse: true, maxTimeMS: 10000 }), coverage]);

  return {
    ...summarize(groups, fxResults ?? [], !sourceModules),
    ...(fxResults === null ? { fxCoverageUnavailable: true } : {})
  };
}

module.exports = { earnings, modules };
