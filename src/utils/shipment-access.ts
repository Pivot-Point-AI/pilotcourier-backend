import { Request } from 'express';
import Shipment, { IShipment } from '../models/Shipment';
import { GUEST_TOKEN_HEADER, hashToken, readToken } from './guest';

export function requestError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}

const objectId = (id: unknown): string => {
  if (typeof id !== 'string' || !/^[a-f\d]{24}$/i.test(id)) throw requestError(400, 'Invalid shipment ID.');
  return id;
};

/** A shipment that belongs to the signed-in user. Ownerless shipments are never returned. */
export async function ownedShipment(req: Request, id: unknown) {
  const shipmentId = objectId(id);
  const userId = (req as any).user?.userId;
  if (!userId) throw requestError(401, 'Authentication required.');
  const shipment = await Shipment.findById(shipmentId);
  if (!shipment) throw requestError(404, 'Shipment not found.');
  if (!shipment.userId || String(shipment.userId) !== userId) throw requestError(403, 'Unauthorized.');
  return shipment;
}

/**
 * A shipment the caller may PAY for: the signed-in owner, or the holder of that one guest shipment's token.
 * The guest token proves possession of the booking only. It is never accepted for reading documents.
 * A wrong or foreign token answers 404 so it reveals nothing about which shipments exist.
 */
export async function payableShipment(req: Request, id: unknown): Promise<IShipment> {
  const userId = (req as any).user?.userId;
  const guestToken = readToken(req, GUEST_TOKEN_HEADER);
  // Credentials are checked before the input, so an anonymous caller learns nothing from validation errors.
  if (!userId && !guestToken) throw requestError(401, 'Authentication required.');
  const shipmentId = objectId(id);

  if (userId) {
    const shipment = await Shipment.findById(shipmentId);
    if (shipment?.userId && String(shipment.userId) === userId) return shipment;
    if (!guestToken) {
      if (!shipment) throw requestError(404, 'Shipment not found.');
      throw requestError(403, 'Unauthorized.');
    }
  }

  // Ownerless, guest-created, and the token hash must match: one lookup, so nothing can be told apart.
  const guest = await Shipment.findOne({ _id: shipmentId, isGuest: true, userId: null, guestTokenHash: hashToken(guestToken as string),
    $or: [{ guestTokenExpiresAt: { $exists: false } }, { guestTokenExpiresAt: { $gt: new Date() } }] });
  if (!guest) throw requestError(404, 'Shipment not found.');
  return guest;
}

/**
 * The single rule for releasing a label, invoice or customs document. All three must hold:
 *   1. the caller is signed in,
 *   2. the shipment belongs to that caller,
 *   3. the payment is completed.
 * A shipment with no owner can never pass, and a guest token is not an input to this check at all.
 */
export function assertDocumentAccess(shipment: Pick<IShipment, 'userId' | 'payment'>, callerId: unknown): void {
  if (typeof callerId !== 'string' || !callerId) throw requestError(401, 'Authentication required.');
  if (!shipment.userId || String(shipment.userId) !== callerId) throw requestError(403, 'Unauthorized.');
  if (shipment.payment?.status !== 'completed') throw requestError(409, 'Documents are available after payment.');
}
