-- A signed-in user may create a file in analysis_files only under a folder named by their own id
-- (#269). The policy checked only the bucket and the owner, so a user could create a file at a path
-- the service-role sync later writes to (<history row id>/…) and read what the sync wrote into it.
-- The update policy is left as it is: it has no USING, so it matches no existing row.
DROP POLICY "Authenticated users can upload files" ON storage.objects;
--> statement-breakpoint
CREATE POLICY "Authenticated users can upload files"
ON storage.objects FOR INSERT TO authenticated
WITH CHECK (
  bucket_id = 'analysis_files'
  AND owner = auth.uid()
  AND (storage.foldername(name))[1] = auth.uid()::text
);
