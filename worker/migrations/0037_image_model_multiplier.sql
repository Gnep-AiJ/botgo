ALTER TABLE image_model_routes ADD COLUMN multiplier_ppm INTEGER CHECK(multiplier_ppm IS NULL OR (multiplier_ppm > 0 AND multiplier_ppm <= 100000000));
