import express from "express"
import { productMiddleware } from "../middleware/authProduct.js"
import { getPlansController } from "../controller/planController.js"

const router = express.Router()

router.get('/', productMiddleware, getPlansController)

export default router