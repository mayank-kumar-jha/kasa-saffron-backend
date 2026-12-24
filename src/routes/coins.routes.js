import { Router } from 'express';
import { getCoinConfig, getMyCoins } from '../controllers/coins.controller.js';
import { verifyJWT } from '../middlewares/auth.middleware.js';

const router = Router();

router.route('/config').get(getCoinConfig);
router.route('/me').get(verifyJWT, getMyCoins);

export default router;
