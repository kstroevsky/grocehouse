import { z } from "zod";



export const moneySchema = z.object({ minor: z.number().int(), currency: z.literal("EUR") });

export const unitSchema = z.enum(["piece", "g", "kg", "ml", "l"]);

export const quantitySchema = z.object({ value: z.number().positive(), unit: unitSchema });

export const stockUnitSchema = z.enum(["piece", "g", "ml"]);
