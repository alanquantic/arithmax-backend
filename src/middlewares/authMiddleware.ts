import express from 'express';
import { prisma } from '../lib/prisma';
import { ValidationError } from '../utils/customErrors';

const jwt: {
  verify: (token: string, secret: string) => unknown;
} = require('jsonwebtoken');

type AuthTokenPayload = {
  userId: number;
  email: string;
  iat?: number;
};

type AuthenticatedRequest = express.Request & {
  user?: {
    id: number;
    email: string;
  };
};

const INVALID_TOKEN_MESSAGE = 'Token invalido o expirado';

export class AuthMiddleware {
  static async authenticate(
    req: AuthenticatedRequest,
    res: express.Response,
    next: express.NextFunction
  ) {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        message: 'Token de autenticacion requerido',
      });
    }

    let payload: AuthTokenPayload;
    try {
      const secret = process.env.JWT_SECRET;

      if (!secret) {
        throw new ValidationError('JWT_SECRET is not configured');
      }

      payload = jwt.verify(authHeader.slice(7), secret) as AuthTokenPayload;
    } catch (error) {
      return res.status(401).json({ message: INVALID_TOKEN_MESSAGE });
    }

    try {
      // Se consulta la BD (no solo el token) para que un cambio de contraseña
      // o la baja del usuario cierren de inmediato las sesiones abiertas
      const user = await prisma.user.findUnique({
        where: { id: payload.userId },
        select: { passwordChangedAt: true },
      });

      const issuedAtMs = (payload.iat ?? 0) * 1000;
      if (
        !user ||
        (user.passwordChangedAt && issuedAtMs < user.passwordChangedAt.getTime())
      ) {
        return res.status(401).json({ message: INVALID_TOKEN_MESSAGE });
      }
    } catch (error) {
      // Una falla de BD no es un token invalido: responder 500, no cerrar sesiones
      return next(error);
    }

    req.user = {
      id: payload.userId,
      email: payload.email,
    };

    next();
  }
}
