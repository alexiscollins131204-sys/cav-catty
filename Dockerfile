FROM node:20-alpine

WORKDIR /app

# Cài font để @napi-rs/canvas hiển thị tiếng Việt có dấu trên Linux
RUN apk add --no-cache fontconfig ttf-dejavu

# Copy package files
COPY package*.json ./

# Install dependencies
RUN npm install

# Copy all other source code
COPY . .

# Expose port 3000 for health checks
EXPOSE 3000

# Start the bot
CMD ["npm", "start"]
