import test from 'node:test';
import assert from 'node:assert/strict';

// Disposable functional example: not imported by application code.
const totalCentavos = (unitPrice, quantity) => unitPrice * quantity;

test('[QA Sentry] aplica el precio unitario a cada unidad', () => {
  assert.equal(totalCentavos(2500, 3), 7500);
});

// QA pilot only: verified commit for manual draft-PR check.
