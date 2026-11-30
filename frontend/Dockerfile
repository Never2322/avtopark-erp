FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build
# архив интерфейса для мобильного приложения: обновление «по воздуху» выходит вместе с каждой выкладкой сайта
RUN node scripts/app-bundle.mjs dist out/app-bundle

FROM nginx:1.27-alpine
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html
COPY --from=build /app/out/app-bundle /usr/share/nginx/html/app-bundle
EXPOSE 80
