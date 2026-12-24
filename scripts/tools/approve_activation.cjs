#!/usr/bin/env node
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  ACTIVATION_FIELDS,
  canonicalActivationPayload,
  getPinnedPublicKey,
  publicKeyFingerprint,
  verifySignedActivation
} = require('../../apps/server/modules/activation/licenseActivation.cjs');

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const eqIndex = token.indexOf('=');
    if (eqIndex !== -1) {
      args[token.slice(2, eqIndex)] = token.slice(eqIndex + 1);
    } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
      args[token.slice(2)] = argv[i + 1];
      i += 1;
    } else {
      args[token.slice(2)] = 'true';
    }
  }
  return args;
}

function readPrivateKey(args) {
  const keyPath = String(args['private-key-file'] || process.env.NOVDA_LICENSE_ED25519_PRIVATE_KEY_FILE || '').trim();
  if (!keyPath) {
    throw new Error('PRIVATE_KEY_FILE_REQUIRED: Pass --private-key-file <path-to-ed25519.pem> or set NOVDA_LICENSE_ED25519_PRIVATE_KEY_FILE');
  }
  const pem = fs.readFileSync(path.resolve(keyPath), 'utf8');
  const privateKey = crypto.createPrivateKey(pem);
  const derivedPubPem = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' }).toString();
  const pinnedPublicKey = getPinnedPublicKey();
  if (publicKeyFingerprint(derivedPubPem) !== publicKeyFingerprint(pinnedPublicKey)) {
    throw new Error('PRIVATE_KEY_FINGERPRINT_MISMATCH: Provided Ed25519 private key does not match the pinned Novda license public key');
  }
  return { privateKey, pinnedPublicKey };
}

function buildSignedActivation(options) {
  const payload = {
    activationId: options.activationId || crypto.randomUUID(),
    companyId: String(options.companyId || '').trim(),
    companyName: String(options.companyName || '').trim(),
    expiresAt: options.expiresAt || null,
    issuedAt: options.issuedAt || new Date().toISOString(),
    machineId: String(options.machineId || '').trim().toUpperCase(),
    requireTicketValidation: options.requireTicketValidation !== false,
    role: String(options.role || '').trim().toLowerCase(),
    schema: 'novda-license-v1',
    status: 'active'
  };
  const canonical = canonicalActivationPayload(payload);
  const signature = crypto.sign(null, Buffer.from(canonical, 'utf8'), options.privateKey).toString('base64');
  const signedActivation = {
    payload: Object.fromEntries(ACTIVATION_FIELDS.map((field) => [field, payload[field]])),
    signature
  };
  const expected = {
    companyId: payload.companyId,
    companyName: payload.companyName,
    machineId: payload.machineId,
    role: payload.role,
    requireTicketValidation: payload.requireTicketValidation,
    status: 'active'
  };
  if (!verifySignedActivation(signedActivation, expected, options.pinnedPublicKey)) {
    throw new Error('LOCAL_SIGNATURE_VERIFICATION_FAILED');
  }
  return signedActivation;
}

async function submitApproval({ apiBaseUrl, adminApiToken, requestId, adminTelegramId, companyId, role, signedActivation }) {
  const url = `${apiBaseUrl.replace(/\/+$/, '')}/api/admin/activation/requests/${encodeURIComponent(requestId)}/approve`;
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-novda-admin-token': adminApiToken
    },
    body: JSON.stringify({
      adminTelegramId,
      companyId,
      role,
      signedActivation
    })
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || !body?.success) {
    const code = body?.error?.code || `HTTP_${response.status}`;
    const msg = body?.error?.message || 'Approval request rejected';
    throw new Error(`${code}: ${msg}`);
  }
  return body.request;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const requestId = String(args['request-id'] || '').trim();
  const machineId = String(args['machine-id'] || '').trim().toUpperCase();
  const companyId = String(args['company-id'] || '').trim();
  const companyName = String(args['company-name'] || companyId).trim();
  const role = String(args.role || 'type').trim().toLowerCase();
  const adminTelegramId = String(args['admin-telegram-id'] || '1526974123').trim();
  const requireTicketValidation = String(args['require-ticket-validation'] ?? 'true').toLowerCase() !== 'false';
  const signOnly = args['sign-only'] === 'true';

  if (!requestId || !machineId || !companyId) {
    throw new Error('USAGE: node scripts/tools/approve_activation.cjs --request-id <uuid> --machine-id <HWID> --company-id <id> --company-name <name> --role <admin|type|print> --private-key-file <pem> [--sign-only --out <file>]');
  }

  let signedActivation;
  if (args['signed-file']) {
    signedActivation = JSON.parse(fs.readFileSync(path.resolve(args['signed-file']), 'utf8'));
  } else {
    const { privateKey, pinnedPublicKey } = readPrivateKey(args);
    signedActivation = buildSignedActivation({
      companyId,
      companyName,
      machineId,
      role,
      requireTicketValidation,
      expiresAt: args['expires-at'] || null,
      privateKey,
      pinnedPublicKey
    });
  }

  if (args.out) {
    fs.writeFileSync(path.resolve(args.out), JSON.stringify(signedActivation, null, 2), 'utf8');
  }
  if (signOnly) {
    console.log(JSON.stringify({
      mode: 'sign-only',
      requestId,
      machineId,
      companyId,
      role,
      out: args.out || null,
      signedActivation: args.out ? undefined : signedActivation
    }, null, 2));
    return;
  }

  const adminTokenPath = String(args['admin-token-file'] || process.env.NOVDA_ADMIN_API_TOKEN_FILE || '').trim();
  const adminApiToken = adminTokenPath
    ? fs.readFileSync(path.resolve(adminTokenPath), 'utf8').trim()
    : String(process.env.NOVDA_ADMIN_API_TOKEN || '').trim();
  if (!adminApiToken) {
    throw new Error('ADMIN_API_TOKEN_REQUIRED: Set NOVDA_ADMIN_API_TOKEN or --admin-token-file (or pass --sign-only)');
  }

  const apiBaseUrl = String(args['api-url'] || process.env.NOVDA_PUBLIC_API_URL || 'https://sync.novdatextile.uz').trim();
  const approved = await submitApproval({
    apiBaseUrl,
    adminApiToken,
    requestId,
    adminTelegramId,
    companyId,
    role,
    signedActivation
  });
  console.log(JSON.stringify({
    success: true,
    requestId: approved.request_id,
    machineId: approved.machine_id,
    companyId: approved.company_id,
    role: approved.role,
    status: approved.status,
    approvedAt: approved.approved_at
  }, null, 2));
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err?.message || err);
    process.exit(1);
  });
}

module.exports = { buildSignedActivation, parseArgs, submitApproval };
