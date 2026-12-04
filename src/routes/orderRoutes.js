import express from "express";
import { productMiddleware } from "../middleware/authProduct.js";
import { createOrderController, upgradeSubscriptionController } from "../controller/OrdersController.js";
import { switchOrderController } from "../controller/swithOrderController.js";

const router = express.Router();

router.post("/", productMiddleware, createOrderController);
router.post("/switch", productMiddleware, switchOrderController);
router.post("/upgrade-plan",productMiddleware, upgradeSubscriptionController)

export default router;
