-- Fecha del ultimo cambio de contraseña: los JWT emitidos antes se rechazan
ALTER TABLE "users"
ADD COLUMN "password_changed_at" TIMESTAMP(3);
