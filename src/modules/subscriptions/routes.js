
import { Router } from 'express';
import pool from '../../config/database.js';
import authenticateProduct from '../../middleware/authProduct.js';

const router = Router();

/**
 * Shared cancellation logic.
 * Used by both subscriptionId and externalUserId APIs.
 */
const cancelSubscriptionById = async (
  subscriptionId,
  productId,
  externalUserId,
  reason
) => {
  const result = await pool.query(
    `UPDATE subscriptions
     SET
       cancel_at_period_end = TRUE,
       cancelled_at = NOW(),
       cancellation_effective_at = expires_at,
       cancellation_reason = $4
     WHERE id = $1
       AND product_id = $2
       AND external_user_id = $3
       AND status = 'active'
       AND starts_at <= NOW()
       AND expires_at > NOW()
       AND cancel_at_period_end = FALSE
     RETURNING
       id,
       status,
       starts_at,
       expires_at,
       cancelled_at,
       cancellation_effective_at,
       cancel_at_period_end`,
    [
      subscriptionId,
      productId,
      externalUserId,
      reason?.trim() || null
    ]
  );

  if (result.rowCount > 0) {
    return {
      statusCode: 200,
      body: {
        success: true,
        message: 'Subscription cancellation scheduled successfully',
        subscription: result.rows[0]
      }
    };
  }

  // Check whether cancellation was already scheduled.
  const existing = await pool.query(
    `SELECT
       id,
       status,
       expires_at,
       cancel_at_period_end,
       cancelled_at,
       cancellation_effective_at
     FROM subscriptions
     WHERE id = $1
       AND product_id = $2
       AND external_user_id = $3`,
    [subscriptionId, productId, externalUserId]
  );

  if (existing.rowCount === 0) {
    return {
      statusCode: 404,
      body: {
        error: 'Subscription not found'
      }
    };
  }

  const subscription = existing.rows[0];

  if (
    subscription.status === 'active' &&
    subscription.cancel_at_period_end
  ) {
    return {
      statusCode: 200,
      body: {
        success: true,
        message: 'Subscription cancellation is already scheduled',
        subscription
      }
    };
  }

  return {
    statusCode: 409,
    body: {
      error: 'Subscription is not eligible for cancellation'
    }
  };
};


// --------------------------------------------------
// POST /api/entitlements/check
// --------------------------------------------------

router.post('/check', authenticateProduct, async (req, res) => {
  const { externalUserId } = req.body ?? {};

  if (
    typeof externalUserId !== 'string' ||
    externalUserId.trim().length === 0
  ) {
    return res.status(400).json({
      error: 'externalUserId is required',
    });
  }

  try {
    const subscriptionResult = await pool.query(
      `SELECT
         s.id AS subscription_id,
         s.status AS subscription_status,
         s.starts_at,
         s.expires_at,
         pl.id AS plan_id,
         pl.code AS plan_code,
         pl.name AS plan_name
       FROM subscriptions s
       JOIN plans pl
         ON pl.id = s.plan_id
        AND pl.product_id = s.product_id
       WHERE s.product_id = $1
         AND s.external_user_id = $2
         AND s.status = 'active'
         AND s.starts_at <= NOW()
         AND s.expires_at > NOW()
       ORDER BY s.expires_at DESC
       LIMIT 1`,
      [req.product.id, externalUserId.trim()]
    );

    if (subscriptionResult.rowCount === 0) {
      return res.status(200).json({
        externalUserId: externalUserId.trim(),
        hasActiveSubscription: false,
        hasPremiumAccess: false,
        plan: null,
        features: {},
        expiresAt: null,
      });
    }

    const subscription = subscriptionResult.rows[0];

    const featureResult = await pool.query(
      `SELECT
         pf.code,
         pf.name,
         pft.enabled
       FROM product_features pf
       LEFT JOIN plan_features pft
         ON pft.feature_id = pf.id
        AND pft.plan_id = $2
        AND pft.product_id = pf.product_id
       WHERE pf.product_id = $1
         AND pf.is_active = TRUE
       ORDER BY pf.code`,
      [req.product.id, subscription.plan_id]
    );

    const features = {};

    for (const feature of featureResult.rows) {
      features[feature.code] = {
        name: feature.name,
        enabled: feature.enabled === true,
      };
    }

    const hasPremiumAccess = Object.entries(features).some(
      ([code, feature]) =>
        code !== 'basic_access' && feature.enabled
    );

    return res.status(200).json({
      externalUserId: externalUserId.trim(),
      hasActiveSubscription: true,
      hasPremiumAccess,
      plan: {
        code: subscription.plan_code,
        name: subscription.plan_name,
      },
      features,
      startsAt: subscription.starts_at,
      expiresAt: subscription.expires_at,
    });

  } catch (error) {
    console.error('Entitlement check failed:', error.message);

    return res.status(500).json({
      error: 'Unable to check subscription entitlement',
    });
  }
});


// --------------------------------------------------
// POST /api/subscriptions/cancel
// Cancel using externalUserId
// --------------------------------------------------

router.post('/cancel', authenticateProduct, async (req, res) => {
  const { externalUserId, reason } = req.body ?? {};

  if (
    typeof externalUserId !== 'string' ||
    externalUserId.trim().length === 0
  ) {
    return res.status(400).json({
      error: 'externalUserId is required',
    });
  }

  if (
    reason !== undefined &&
    reason !== null &&
    typeof reason !== 'string'
  ) {
    return res.status(400).json({
      error: 'reason must be a string',
    });
  }

  try {
    const userId = externalUserId.trim();
    const productId = req.product.id;

    // Find all currently active subscriptions for this product/user.
    const activeSubscriptions = await pool.query(
      `SELECT id
       FROM subscriptions
       WHERE product_id = $1
         AND external_user_id = $2
         AND status = 'active'
         AND starts_at <= NOW()
         AND expires_at > NOW()`,
      [productId, userId]
    );

    if (activeSubscriptions.rowCount === 0) {
      return res.status(404).json({
        error: 'No active subscription found for this user',
      });
    }

    if (activeSubscriptions.rowCount > 1) {
      return res.status(409).json({
        error: 'Multiple active subscriptions found for this user. Please contact support.',
      });
    }

    const subscriptionId = activeSubscriptions.rows[0].id;

    // Reuse the shared cancellation logic.
    const result = await cancelSubscriptionById(
      subscriptionId,
      productId,
      userId,
      reason
    );

    return res.status(result.statusCode).json(result.body);

  } catch (error) {
    console.error(
      'Subscription cancellation by externalUserId failed:',
      error.message
    );

    return res.status(500).json({
      error: 'Unable to cancel subscription',
    });
  }
});


// --------------------------------------------------
// POST /api/subscriptions/:subscriptionId/cancel
// Existing API - retained for backward compatibility
// --------------------------------------------------

router.post('/:subscriptionId/cancel', authenticateProduct, async (req, res) => {
  const { subscriptionId } = req.params;
  const { externalUserId, reason } = req.body ?? {};

  if (
    typeof externalUserId !== 'string' ||
    externalUserId.trim().length === 0
  ) {
    return res.status(400).json({
      error: 'externalUserId is required',
    });
  }

  if (
    reason !== undefined &&
    reason !== null &&
    typeof reason !== 'string'
  ) {
    return res.status(400).json({
      error: 'reason must be a string',
    });
  }

  try {
    const result = await cancelSubscriptionById(
      subscriptionId,
      req.product.id,
      externalUserId.trim(),
      reason
    );

    return res.status(result.statusCode).json(result.body);

  } catch (error) {
    console.error('Subscription cancellation failed:', error.message);

    return res.status(500).json({
      error: 'Unable to cancel subscription',
    });
  }
});

export default router;
