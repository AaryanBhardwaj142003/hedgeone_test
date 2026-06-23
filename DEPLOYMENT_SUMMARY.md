# HedgeOne ERP - Complete Deployment Guide

This workspace has been consolidated into a monorepo and pushed to GitHub:
**GitHub Repository**: [https://github.com/AaryanBhardwaj142003/hedgeone_test.git](https://github.com/AaryanBhardwaj142003/hedgeone_test.git)

---

## 1. Database Setup (Supabase)

Before running the backend or frontend in production, make sure the database is initialized.

1. Go to the **Supabase Dashboard** (https://supabase.com/dashboard) and open your project.
2. Go to the **SQL Editor** from the left-hand menu.
3. Open the file [setup-database.sql](ERP-Frontend/setup-database.sql) in your local editor, copy its contents, paste them into the SQL Editor, and click **Run**.
4. Check the **Table Editor** to verify that all tables (such as `users`, `products`, `inventory`, `sales_orders`, etc.) have been successfully created.

---

## 2. Backend Deployment (Render)

The backend service is located in the `ERP-Backend` subdirectory. Follow these steps to host it on Render:

1. Log in to [Render Dashboard](https://dashboard.render.com).
2. Click **New +** in the top right and select **Web Service**.
3. Choose **Connect a repository** and select your `hedgeone_test` repository.
4. Set the following details:
   - **Name**: `hedgeone-backend`
   - **Region**: Select the closest region to your database (e.g., `Singapore` or `Oregon`)
   - **Branch**: `main`
   - **Root Directory**: `ERP-Backend`
   - **Runtime**: `Node`
   - **Build Command**: `npm install && npm run build`
   - **Start Command**: `npm start`
5. Click **Advanced** and add the following **Environment Variables**:
   - `PORT`: `4000` (Render will automatically bind this)
   - `NODE_ENV`: `production`
   - `SUPABASE_URL`: `https://nelwqjdfpjjnojtvcndt.supabase.co`
   - `SUPABASE_SERVICE_ROLE_KEY`: `your-supabase-service-role-key` (Must be the secret service_role key, NOT the anon key!)
   - `CORS_ORIGIN`: `https://your-frontend-domain.vercel.app` (You can update this after Vercel deployment)
   - `FRONTEND_URL`: `https://your-frontend-domain.vercel.app` (Used for generating redirects and email auth links)
6. Click **Create Web Service**.
7. Once successfully built, copy the generated Render URL (e.g., `https://hedgeone-backend.onrender.com`). You will need this for the frontend!

---

## 3. Frontend Deployment (Vercel)

The frontend is a Next.js application located in the `ERP-Frontend` subdirectory. Follow these steps to host it on Vercel:

1. Log in to the [Vercel Dashboard](https://vercel.com/dashboard).
2. Click **Add New...** and choose **Project**.
3. Import your `hedgeone_test` repository.
4. Configure the project details:
   - **Project Name**: `hedgeone-frontend`
   - **Framework Preset**: `Next.js`
   - **Root Directory**: Click **Edit** next to the Root Directory, navigate into `ERP-Frontend`, and click **Select**.
   - **Build Command**: Leave default (`next build` or `npm run build`)
   - **Output Directory**: Leave default (`.next`)
5. Under **Environment Variables**, add the following keys and values:
   - `NEXT_PUBLIC_SUPABASE_URL`: `https://nelwqjdfpjjnojtvcndt.supabase.co`
   - `NEXT_PUBLIC_SUPABASE_ANON_KEY`: `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...` (Use the anon key from your Supabase dashboard)
   - `SUPABASE_SERVICE_ROLE_KEY`: `your-supabase-service-role-key` (Secret service_role key)
   - `NEXT_PUBLIC_ERP_API_URL`: `https://your-backend-domain.onrender.com` (Use the Render URL copied from step 2 above!)
6. Click **Deploy**. Vercel will build and launch your application.
7. Once deployed, copy your Vercel deployment URL (e.g., `https://hedgeone-frontend.vercel.app`) and add it to the `CORS_ORIGIN` and `FRONTEND_URL` settings in Render.

---

## 4. Verification

After deployment, check the application by performing the following checks:
1. Navigate to your Vercel URL.
2. Sign up for a new account (e.g., at `/auth/sign-up`).
3. Confirm that the confirmation email is received and that clicking the verification link redirects you to your Vercel application.
4. Log in and confirm the dashboard queries the database and backend API successfully.
