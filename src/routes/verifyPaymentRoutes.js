import { Router } from "express";
import { productMiddleware } from "../middleware/authProduct.js";
import { verifyPaymentController } from "../controller/verifyPaymentController.js";


const router = Router();

router.post("/", productMiddleware, verifyPaymentController);

export default router;